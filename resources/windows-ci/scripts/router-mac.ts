/** `--routerMac`, the router's MAC address on the CI network, in the form nft prints it. */
const routerMacOption = (options?: Record<string, unknown>): string => {
  const routerMac = String(options?.routerMac ?? "").toLowerCase()
  if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(routerMac)) {
    throw new Error(
      "Pass --routerMac=<the router's MAC address on the CI network>. The README of resources/windows-ci says how to read it.",
    )
  }
  return routerMac
}

export { routerMacOption }
