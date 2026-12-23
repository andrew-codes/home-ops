# mac-runner

Sets up the dedicated Mac mini that runs backroom's CI and, later, work for Infinitary. After the by-hand first steps below, one command takes the Mac to fully set up over SSH with Ansible, and the same command is safe to run again.

## What the deploy sets up

Run as the admin account, over SSH, by `ansible-playbook` (`scripts/playbook.ts` starts it):

| Step                     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sudoers                  | Writes the one sudoers file `/etc/sudoers.d/90-mac-runner-admin` (passwordless sudo for the admin account). BACK-23 removes it when the launcher takes over. `verify` also reads the whole sudo policy for the admin (`sudo -l`, from `/etc/sudoers` and every file it includes) and fails if any rule but the deploy's lets the admin skip the password or a `Defaults` entry turns authentication off, so removing the deploy's file ends passwordless sudo.    |
| Xcode command line tools | Installs them with `softwareupdate`, with no window and no Apple Account. `verify` builds and runs a small C program with them.                                                                                                                                                                                                                                                                                                                                   |
| SSH                      | Writes the admin's `authorized_keys` from the operator key list, then a drop-in that turns password and keyboard-interactive sign-in and root login off. `verify` reads sshd's settings for its own connection, as the admin and as root (`sshd -T -C`), so a `Match` block that turns one back on for them fails it.                                                                                                                                             |
| Settings                 | Computer name `Mac runner`, host name `mac-runner`, no sleep (`pmset sleep 0`, `disksleep 0`, `displaysleep 0`), restart after a power cut (`autorestart 1`). It requires FileVault to be off and stops when it is on.                                                                                                                                                                                                                                            |
| macOS                    | Installs any pending macOS 27 update (needs the admin password on stdin; the install runs in the background and its exit status is read; Ansible then restarts the Mac, waits out the offline period, and checks that the update is gone). It stops rather than start its installer beside, or restart the Mac during, a `softwareupdate` it did not start; the next deploy finishes the restart. Other major versions are left alone.                            |
| CI user                  | Creates `backroom-ci`, a standard user (not in the admin group), hidden from the login window, with a random password nobody keeps. The admin's home becomes mode 700 and the CI user's home is its own.                                                                                                                                                                                                                                                          |
| devtools                 | Clones [devtools](https://github.com/andrew-codes/devtools) and runs devtools' macOS setup for the `personal` profile, without its Mac App Store step (this Mac has no Apple Account) and answering its one prompt: Determinate Nix, nix-darwin, Homebrew (through nix-homebrew), the casks it lists, and Infinitary (its cask). `verify` runs the admin's Node.js, Python and Go and fails one that is missing or that only the system's `/usr/bin` answers for. |
| CI tools                 | `brew bundle` from [`src/deployment/files/Brewfile`](src/deployment/files/Brewfile): Go, Packer (HashiCorp's tap), QEMU, xz and swtpm. The GitHub Actions runner is unpacked, unregistered, in the CI user's home.                                                                                                                                                                                                                                                |
| Screen Sharing           | Turns Screen Sharing (VNC) on with `launchctl` and limits it to the admin account (SSH too: the account is the only member of both access groups). See below.                                                                                                                                                                                                                                                                                                     |

Infinitary is installed by devtools' cask in `/Applications`. The deploy does not join the Mac to a first mate. When an Infinitary joins this Mac by its address it copies its own app into `~/Applications` of the signed-in account, replacing any copy there, and never touches the account's data, so the cask's copy and the joined copy are separate files. Join the Mac from Infinitary's Settings once `verify` passes.

## Commands

```bash
nx run mac-runner:deploy
nx run mac-runner:verify
```

Both read the Mac's address, the admin account and the operator keys the way the other computers do:

| Value         | Option                               | 1Password fallback                             |
| ------------- | ------------------------------------ | ---------------------------------------------- |
| Address       | `--host=<ipv4>`                      | `mac-runner/ip`                                |
| Admin account | `--user=<name>`                      | `mac-runner/username`                          |
| Operator keys | `--sshPublicKeysFile=<file of keys>` | `firstmate-vm/public`, the list firstmate uses |
| Password      | environment `MAC_RUNNER_PASSWORD`    | none: only the app's Secrets hands it over     |

You may keep the password in your own vault (by-hand step 3), but no deploy reads it from there. The password is never an option and is never written to a file or a command line. It is sudo's password until the sudoers file exists (the first deploy), and `softwareupdate`'s when a macOS update is pending. A deploy that needs it is started by the app's Secrets as `apps/mac-runner/scripts/deploy.sh` (the program the `deploy` target runs), with the same options and the password in `MAC_RUNNER_PASSWORD`; the script hands it to the deploy on standard input and keeps it out of every other program's environment. Started through Nx, the script refuses a password, because Nx keeps it in its own environment and every task's. `--devtools=false` skips the long devtools step.

`verify` prints PASS or FAIL for each item and exits non-zero when any fails. It changes nothing (its compile check builds in a temporary folder it removes again) and needs no password.

## By-hand first steps, and after a wipe

Apple's first screens cannot be answered by Ansible, so a person at a display and keyboard does them once, and again after every wipe:

1. Connect the Mac to power and, by cable, to the network, with a display, keyboard and mouse. Press the power button.
2. Pick the language and region. At Accessibility, click Not Now. If it asks for Wi-Fi, click Other Network Options and choose the cable. If it offers to transfer data or use an iPhone, choose Set up as new.
3. Create the admin account with a strong password and save it in 1Password. At Apple Account, click Other Sign-In Options, then Sign in Later in Settings.
4. Agree to Apple's terms. Skip or turn off Location Services, Analytics, Screen Time, Siri and Apple Intelligence. At FileVault, click Not Now.
5. In System Settings, General, Sharing, turn on Remote Login. Note the address it shows.
6. In Terminal on the Mac, type this line, which authorises only firstmate's key (the `squ` filter keeps the account's other keys out): `mkdir .ssh; curl https://github.com/andrew-codes.keys | grep squ | tee .ssh/authorized_keys`. Exactly one line starting with `ssh-ed25519` must appear.
   After step 6 the by-hand part is over. Everything else, the deploy included, is the crew's: it runs `apps/mac-runner/scripts/deploy.sh` with the password from the app's Secrets, and the deploy replaces `authorized_keys` with the operator list. Pairing the Mac with Infinitary stays the captain's click in Settings. Every command that reaches the Mac (deploy, verify, the screen-sharing check, the restart check) runs from the operator's own laptop, the one whose `~/.ssh/mac-runner-<address>.known_hosts` holds the Mac's key; only the tests that use a disposable local sshd run elsewhere.

The deploy and `verify` remember the Mac's host key the first time, in `~/.ssh/mac-runner-<address>.known_hosts` of the computer that runs them, and refuse a different one, whatever that computer's ssh configuration says, because the deploy sends the admin password over that connection. Every connection, the first one and Ansible's reconnects included, is bound to the address given with `--host`: a `HostName`, `Port` or `HostKeyAlias` in the ssh configuration cannot point it at another machine, while a `ProxyJump` or `ProxyCommand` route for that address still carries it. Each connection checks only that one file: it ignores `~/.ssh/known_hosts`, the global store, a `KnownHostsCommand`, DNS records and host certificates, and never lets the Mac add keys to the file. The first connection logs in with nothing, so no key or password reaches the Mac before its key is on record; the deploy stops before any login when the file still holds no record for the address. [`scripts/host-trust.ts`](scripts/host-trust.ts) lists the options. After a wipe the Mac has a new host key, so the crew removes that file before the next run: `rm ~/.ssh/mac-runner-<address>.known_hosts`.

## Screen Sharing and the missing monitor

Screen Sharing is on for the admin account only: the group `com.apple.access_screensharing` holds that one account, so the CI user cannot connect. Connect from another Mac with Finder's Go, Connect to Server, `vnc://<address>`, and sign in as the admin account.

An Apple silicon Mac mini with no display attached makes a virtual display for the connection, at a low resolution by default. In the Screen Sharing app's Connection menu, View, Turn Dynamic Resolution On resizes it to the window, and High Performance mode (macOS 14 or newer on both Macs) gives a sharper picture. A desktop appears only after the account has signed in at the login window, because the deploy does not turn on automatic login (it would keep the admin password on disk). After a restart, connect and type the password at the login window. A monitor-less picture that is wrong or stays black is the sign that an HDMI dummy plug is needed.

If macOS refuses to turn Screen Sharing on from the command line, the deploy stops and says which switch to flip in System Settings, General, Sharing.

## Nx targets

| Target   | What it does                                                                                        |
| -------- | --------------------------------------------------------------------------------------------------- |
| `deploy` | Runs the deploy play against the Mac.                                                               |
| `verify` | Prints PASS or FAIL for each setting and tool.                                                      |
| `lint`   | `ansible-playbook --syntax-check` of both plays.                                                    |
| `test`   | Jest: the scripts, and `verify.yml` against recorded readings (skipped without `ansible-playbook`). |

`deploy` is excluded from `yarn deploy/all`: it needs the Mac on and reachable, the admin password, and a person who started it on purpose. See [Deploy exclusions](../../README.md#deploy-exclusions).

## Not done here

Joining the Mac to Infinitary, wiping the Mac for each job, later macOS updates by someone else, the job recipe (BACK-22) and the launcher (BACK-23).
