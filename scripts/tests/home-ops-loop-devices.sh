# Sourced by the tests that fit drives in a container. Sets loop_devices to docker's options for it: the container can open
# the loop devices of these numbers and no other device of this computer. The numbers are kept for these tests: a program
# that asks Linux for a loop device gets the lowest free number. The options also let the program under test keep others
# out, which works for the processes of its own container.
loop_devices=(--device /dev/loop-control --env LOOP_DEVICES=15580-15611
  --cap-add SYS_ADMIN --cgroupns private --security-opt writable-cgroups=true --security-opt apparmor=unconfined
  --tmpfs /sys/dev/block)
for number in $(seq 15580 15611); do
  loop_devices+=(--device-cgroup-rule "b 7:$number rwm")
done
