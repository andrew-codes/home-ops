"""Windows process identity and ownership for test-run cleanup."""

import ctypes as c
from ctypes import wintypes as w
import functools
import ntpath
import os
from pathlib import Path


kernel = c.WinDLL("kernel32", use_last_error=True)
security = c.WinDLL("advapi32", use_last_error=True)
native = c.WinDLL("ntdll")
shell = c.WinDLL("shell32", use_last_error=True)


class UnicodeString(c.Structure):
    _fields_ = [("length", w.USHORT), ("capacity", w.USHORT), ("buffer", w.LPVOID)]


class ProcessInformation(c.Structure):
    # The prefix of SYSTEM_PROCESS_INFORMATION through its parent process ID.
    _fields_ = [
        ("next_entry", w.ULONG), ("threads", w.ULONG), ("working_set", c.c_longlong),
        ("faults", w.ULONG), ("peak_threads", w.ULONG), ("cycles", c.c_ulonglong),
        ("created", c.c_longlong), ("user_time", c.c_longlong), ("kernel_time", c.c_longlong),
        ("image", UnicodeString), ("priority", w.LONG), ("pid", w.HANDLE), ("parent", w.HANDLE),
    ]


def api(library, name, result, *args):
    call = getattr(library, name)
    call.restype, call.argtypes = result, args
    return call


out_ptr = c.POINTER(w.LPVOID)
out_dword = c.POINTER(w.DWORD)
file_time = c.POINTER(w.FILETIME)
open_process = api(kernel, "OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
current_process = api(kernel, "GetCurrentProcess", w.HANDLE)
close_handle = api(kernel, "CloseHandle", w.BOOL, w.HANDLE)
local_free = api(kernel, "LocalFree", w.HLOCAL, w.HLOCAL)
wait = api(kernel, "WaitForSingleObject", w.DWORD, w.HANDLE, w.DWORD)
terminate = api(kernel, "TerminateProcess", w.BOOL, w.HANDLE, w.UINT)
process_times = api(kernel, "GetProcessTimes", w.BOOL, w.HANDLE, file_time, file_time, file_time, file_time)
open_token = api(security, "OpenProcessToken", w.BOOL, w.HANDLE, w.DWORD, c.POINTER(w.HANDLE))
token_information = api(security, "GetTokenInformation", w.BOOL, w.HANDLE, c.c_int, w.LPVOID, w.DWORD, out_dword)
length_sid = api(security, "GetLengthSid", w.DWORD, w.LPVOID)
file_security = api(security, "GetNamedSecurityInfoW", w.DWORD, w.LPWSTR, c.c_int, w.DWORD,
                    out_ptr, out_ptr, out_ptr, out_ptr, out_ptr)
system_information = api(native, "NtQuerySystemInformation", w.LONG, c.c_int, w.LPVOID, w.ULONG, out_dword)
process_information = api(native, "NtQueryInformationProcess", w.LONG, w.HANDLE, c.c_int, w.LPVOID, w.ULONG, out_dword)
argv_from_line = api(shell, "CommandLineToArgvW", c.POINTER(w.LPWSTR), w.LPCWSTR, c.POINTER(c.c_int))

QUERY_AND_WAIT = 0x1000 | 0x100000  # PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE
TERMINATE = 0x0001
WAIT_TIMEOUT = 258
UNKNOWN = object()
BUFFER_TOO_SMALL = {-1073741820, -1073741789}  # STATUS_INFO_LENGTH_MISMATCH, STATUS_BUFFER_TOO_SMALL


def read_information(call, *args, size=512):
    needed = w.DWORD()
    while True:
        buffer = c.create_string_buffer(size)
        status = call(*args, buffer, size, c.byref(needed))
        if status == 0:
            return buffer
        if status not in BUFFER_TOO_SMALL:
            return None
        size = max(2 * size, needed.value)


def boot_id():
    # SystemBootEnvironmentInformation starts with the current boot's GUID.
    data = read_information(system_information, 90)
    if data is None:
        raise RuntimeError("leftovers: could not identify the Windows boot")
    return bytes(data[:16]).hex()


def creation_time(process):
    created, exited, kernel_time, user_time = (w.FILETIME() for _ in range(4))
    if not process_times(process, *(c.byref(value) for value in (created, exited, kernel_time, user_time))):
        return UNKNOWN
    return (created.dwHighDateTime << 32) | created.dwLowDateTime


def started(pid):
    process = open_process(QUERY_AND_WAIT, False, pid)
    if not process:
        # Access denied is not evidence the run ended.
        return None if c.get_last_error() == 87 else UNKNOWN  # ERROR_INVALID_PARAMETER
    try:
        state = wait(process, 0)
        if state == 0:
            return None
        created = creation_time(process) if state == WAIT_TIMEOUT else UNKNOWN
        return UNKNOWN if created is UNKNOWN else str(created)
    finally:
        close_handle(process)


def process_user(process):
    token, size = w.HANDLE(), w.DWORD()
    if not open_token(process, 0x0008, c.byref(token)):  # TOKEN_QUERY
        return None
    try:
        token_information(token, 1, None, 0, c.byref(size))  # TokenUser begins with a SID pointer.
        buffer = c.create_string_buffer(size.value)
        if token_information(token, 1, buffer, size, c.byref(size)):
            sid = w.LPVOID.from_buffer(buffer)
            return c.string_at(sid, length_sid(sid))
        return None
    finally:
        close_handle(token)


@functools.lru_cache(maxsize=None)
def own_user():
    return process_user(current_process())


def owns_folder(folder):
    sid, descriptor = w.LPVOID(), w.LPVOID()
    # SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION.
    if file_security(str(folder), 1, 1, c.byref(sid), None, None, None, c.byref(descriptor)):
        return False
    try:
        return bool(sid) and own_user() == c.string_at(sid, length_sid(sid))
    finally:
        local_free(descriptor)


def processes():
    # The snapshot binds each PID and parent PID to the process's creation time.
    data = read_information(system_information, 5, size=64 * 1024)  # SystemProcessInformation
    if data is None:
        raise RuntimeError("leftovers: could not list Windows processes")
    rows, offset = {}, 0
    while True:
        row = ProcessInformation.from_buffer(data, offset)
        if row.pid:
            rows[row.pid] = (row.parent, row.created)
        if not row.next_entry:
            return rows
        offset += row.next_entry


def arguments(process):
    # ProcessCommandLineInformation copies the line without remote memory reads.
    data = read_information(process_information, process, 60)
    if data is None:
        return ()
    line = UnicodeString.from_buffer(data)
    if not line.length:
        return ()
    count = c.c_int()
    parsed = argv_from_line(c.wstring_at(line.buffer, line.length // 2), c.byref(count))
    if not parsed:
        return ()
    try:
        return tuple(parsed[:count.value])
    finally:
        local_free(parsed)


def names_folder(argument, folders):
    _, equals, value = argument.partition("=")
    candidate = value if equals and argument.startswith("-") else argument
    drive, tail = ntpath.splitdrive(candidate)
    if not drive or not tail.startswith(("\\", "/")):
        return False
    path = Path(ntpath.normpath(candidate))
    for part in (path, *path.parents):
        for folder in folders:
            if part == folder:
                try:
                    # Windows directories can opt into case sensitivity.
                    if part.samefile(folder):
                        return True
                except OSError:
                    continue
    return False


def stop_owned_processes(folders, ancestors_of, live_owners):
    rows = processes()
    user = own_user()
    if user is None:
        return []

    def lineage(pid):
        seen = set()
        while pid in rows and pid not in seen:
            seen.add(pid)
            parent, created = rows[pid]
            yield pid
            # A reused parent PID is not an ancestor of a process that predates it.
            if parent not in rows or rows[parent][1] > created:
                break
            pid = parent

    spared = {ancestor for pid in ancestors_of for ancestor in lineage(pid)}
    stopped = []
    for pid, (_, created) in rows.items():
        if pid in spared or live_owners.intersection(lineage(pid)):
            continue
        process = open_process(QUERY_AND_WAIT | TERMINATE, False, pid)
        if not process:
            continue
        try:
            if wait(process, 0) != WAIT_TIMEOUT or creation_time(process) != created or process_user(process) != user:
                continue
            if any(names_folder(argument, folders) for argument in arguments(process)):
                # Do not signal a bare PID after checking the process behind it.
                if terminate(process, 1):
                    stopped.append(pid)
        finally:
            close_handle(process)
    return stopped
