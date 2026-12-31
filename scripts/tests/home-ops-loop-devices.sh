# Sourced by the tests that fit drives in a container. Sets loop_devices to docker's options for it: the container can open
# the loop devices of these numbers and no other device of this computer. The numbers are kept for these tests: a program
# that asks Linux for a loop device gets the lowest free number. The options also let the program under test keep others
# out, which works for the processes of its own container.

# The runs that are over and left a drive here. Its file is named after its run (OWN in home-ops-disk-sync-container.py).
# Docker Desktop has its loop devices in a VM, where this finds none.
ended_runs=$(python3 -B - "$(dirname "$leftovers")" <<'END'
import pathlib, re, sys
sys.path.insert(0, sys.argv[1])
import leftovers
owners = set()
for file in pathlib.Path("/sys/block").glob("loop*/loop/backing_file"):
    try:
        owners.update(re.findall(r"/disk-sync-test\.(\w+\.\d+\.\w+\.\d+)\.", file.read_text()))
    except OSError:  # The device went meanwhile.
        pass
print(*filter(leftovers.ended, owners))
END
)
loop_devices=(--device /dev/loop-control --env LOOP_DEVICES=15580-15611 --env HOME_OPS_TEST_RUN --env "ENDED_RUNS=$ended_runs"
  --cap-add SYS_ADMIN --cgroupns private --security-opt writable-cgroups=true --security-opt apparmor=unconfined
  --tmpfs /sys/dev/block)
for number in $(seq 15580 15611); do
  loop_devices+=(--device-cgroup-rule "b 7:$number rwm")
done
