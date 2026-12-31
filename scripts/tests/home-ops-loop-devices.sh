# Sourced by the tests that fit loop devices in a container, once they have built $image. Sets loop_devices to docker's
# options for it. They allow only numbers that no device of this computer has now: 7 is the major number of every loop
# device, and 259 the one of their partitions and also of this computer's own NVMe drives.
loop_devices=(--device /dev/loop-control)
free=
for device in $(docker run --rm --network none "$image" sh -c '
  cd /sys/dev/block
  number=0 left=32
  while [ "$left" -gt 0 ]; do
    [ -e "7:$number/loop" ] || { echo "7:$number"; left=$((left - 1)); }
    number=$((number + 1))
  done
  number=0 left=8
  while [ "$left" -gt 0 ]; do
    [ -e "259:$number" ] || { echo "259:$number"; left=$((left - 1)); }
    number=$((number + 1))
  done'); do
  case "$device" in
    7:*) loop_devices+=(--device-cgroup-rule "b $device rwm") free="$free ${device#7:}" ;;
    *) loop_devices+=(--device-cgroup-rule "b $device rm") ;;
  esac
done
loop_devices+=(--env "FREE_LOOP_DEVICES=$free")
