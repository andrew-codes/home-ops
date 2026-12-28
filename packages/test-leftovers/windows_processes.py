"""Windows test-run ownership through named job objects."""

import _winapi
import ctypes as c
from ctypes import wintypes as w
import functools
import hashlib
import os
import subprocess
import sys
import time

kernel = c.WinDLL("kernel32", use_last_error=True)
security = c.WinDLL("advapi32", use_last_error=True)
native = c.WinDLL("ntdll")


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
create_job = api(kernel, "CreateJobObjectW", w.HANDLE, w.LPVOID, w.LPCWSTR)
open_job = api(kernel, "OpenJobObjectW", w.HANDLE, w.DWORD, w.BOOL, w.LPCWSTR)
assign_job = api(kernel, "AssignProcessToJobObject", w.BOOL, w.HANDLE, w.HANDLE)
in_job = api(kernel, "IsProcessInJob", w.BOOL, w.HANDLE, w.HANDLE, c.POINTER(w.BOOL))
query_job = api(kernel, "QueryInformationJobObject", w.BOOL, w.HANDLE, c.c_int, w.LPVOID, w.DWORD, out_dword)
terminate_job = api(kernel, "TerminateJobObject", w.BOOL, w.HANDLE, w.UINT)

QUERY_AND_WAIT = 0x1000 | 0x100000  # PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE
PROCESS_TERMINATE = 0x0001
JOB_QUERY, JOB_TERMINATE = 0x0004, 0x0008
WAIT_TIMEOUT = 258
UNKNOWN = object()


def boot_id():
    # SystemBootEnvironmentInformation starts with the current boot's GUID.
    data = c.create_string_buffer(64)
    if system_information(90, data, len(data), None) != 0:
        raise RuntimeError("leftovers: could not identify the Windows boot")
    return bytes(data[:16]).hex()


def started(pid):
    if not 0 < pid < 2**32:
        return UNKNOWN
    process = open_process(QUERY_AND_WAIT, False, pid)
    if not process:
        # Access denied is not evidence the run ended.
        return None if c.get_last_error() == 87 else UNKNOWN  # ERROR_INVALID_PARAMETER
    try:
        state = wait(process, 0)
        if state == 0:
            return None
        created, exited, kernel_time, user_time = (w.FILETIME() for _ in range(4))
        if state != WAIT_TIMEOUT or not process_times(process, *(c.byref(value) for value in
                                                               (created, exited, kernel_time, user_time))):
            return UNKNOWN
        return str((created.dwHighDateTime << 32) | created.dwLowDateTime)
    finally:
        close_handle(process)


@functools.lru_cache(maxsize=None)
def own_user():
    token, size = w.HANDLE(), w.DWORD()
    if not open_token(current_process(), 0x0008, c.byref(token)):  # TOKEN_QUERY
        raise c.WinError(c.get_last_error())
    try:
        token_information(token, 1, None, 0, c.byref(size))  # TokenUser begins with a SID pointer.
        buffer = c.create_string_buffer(size.value)
        if not token_information(token, 1, buffer, size, c.byref(size)):
            raise c.WinError(c.get_last_error())
        sid = w.LPVOID.from_buffer(buffer)
        return c.string_at(sid, length_sid(sid))
    finally:
        close_handle(token)


def owns_folder(folder):
    sid, descriptor = w.LPVOID(), w.LPVOID()
    # SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION.
    if file_security(str(folder), 1, 1, c.byref(sid), None, None, None, c.byref(descriptor)):
        return False
    try:
        return bool(sid) and own_user() == c.string_at(sid, length_sid(sid))
    finally:
        local_free(descriptor)


def job_name(folder, owner):
    key = f"{os.path.normcase(folder.resolve())}\n{owner}"
    return "Global\\home-ops-test-run-" + hashlib.sha256(key.encode()).hexdigest()


def record_run(folder, owner):
    name = job_name(folder, owner)
    c.set_last_error(0)
    job = create_job(None, name)
    status = c.get_last_error()
    if not job:
        raise c.WinError(status)
    try:
        if status == 183:  # ERROR_ALREADY_EXISTS
            raise FileExistsError("leftovers: the Windows test job already exists")
        # Start the keeper before the owner joins, so stopping members cannot close the keeper's handle.
        keeper = retain_job_name(job)
        with keeper.stdin:
            if not assign_job(job, current_process()):
                raise c.WinError(c.get_last_error())
    finally:
        close_handle(job)


def retain_job_name(job):
    current = current_process()
    retained = _winapi.DuplicateHandle(current, job, current, 0, True, _winapi.DUPLICATE_SAME_ACCESS)
    try:
        return subprocess.Popen([sys.executable, "-I", "-S", "-B", os.path.abspath(__file__), str(retained)],
                                stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                creationflags=subprocess.DETACHED_PROCESS,
                                startupinfo=subprocess.STARTUPINFO(lpAttributeList={"handle_list": [retained]}))
    finally:
        _winapi.CloseHandle(retained)


def lookup_job(folder, owner, rights):
    job = open_job(rights, False, job_name(folder, owner))
    if not job and c.get_last_error() != 2:  # ERROR_FILE_NOT_FOUND
        raise c.WinError(c.get_last_error())
    return job


def is_member(process, job):
    member = w.BOOL()
    if not in_job(process, job, c.byref(member)):
        raise c.WinError(c.get_last_error())
    return bool(member.value)


def inherited_run(folder, owner):
    job = lookup_job(folder, owner, JOB_QUERY)
    if not job:
        return False
    try:
        return is_member(current_process(), job)
    finally:
        close_handle(job)


def job_members(job):
    count = 16
    while True:
        pids_type = c.c_size_t * count
        data = c.create_string_buffer(2 * c.sizeof(w.DWORD) + c.sizeof(pids_type))
        if query_job(job, 3, data, len(data), None):  # JobObjectBasicProcessIdList
            assigned, listed = (w.DWORD * 2).from_buffer(data)
            if assigned == listed:
                return set(pids_type.from_buffer(data, 2 * c.sizeof(w.DWORD))[:listed])
        elif c.get_last_error() != 234:  # ERROR_MORE_DATA
            raise c.WinError(c.get_last_error())
        count *= 2


def keep_until_empty(job):
    try:
        # EOF means the owner finished assigning itself or died before it could.
        sys.stdin.buffer.read(1)
        while True:
            try:
                if not job_members(job):
                    return
            except OSError:
                # An unreadable membership list is not enough to release the name.
                pass
            time.sleep(0.1)
    finally:
        close_handle(job)


def stop_member(pid, job):
    process = open_process(QUERY_AND_WAIT | PROCESS_TERMINATE, False, pid)
    if not process:
        return
    try:
        # The PID list can be stale. Keep the checked handle through termination.
        if wait(process, 0) == WAIT_TIMEOUT and is_member(process, job):
            terminate(process, 1)
    finally:
        close_handle(process)


def stop_run(folder, owner, finishing):
    job = lookup_job(folder, owner, JOB_QUERY | JOB_TERMINATE)
    if not job:
        return True
    try:
        # A surviving descendant cannot leave its inherited job or reap that job itself.
        if is_member(current_process(), job) != finishing:
            return False
        if not finishing and not terminate_job(job, 1):
            return False
        exempt = {os.getpid()} if finishing else set()
        deadline = time.monotonic() + 5
        while True:
            members = job_members(job) - exempt
            if not members:
                return True
            if time.monotonic() >= deadline:
                return False
            if finishing:
                for pid in members:
                    stop_member(pid, job)
            time.sleep(0.05)
    finally:
        close_handle(job)


if __name__ == "__main__":
    keep_until_empty(int(sys.argv[1]))
