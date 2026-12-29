/**
 * The shell lines with which a stand-in midclt takes a call. As the client of
 * TrueNAS 27 does, they read standard input for a final "-". $call is then the
 * method with its arguments as the NAS gets them, and `calls` logs it.
 * `commandLines` logs what the process list of the NAS shows.
 */
export const takeCall = (calls: string, commandLines: string): string => `
echo "$*" >> '${commandLines}'
call="$*"
for last; do :; done
[ "$last" = - ] && call="\${call%-}$(cat)"
echo "$call" >> '${calls}'
`
