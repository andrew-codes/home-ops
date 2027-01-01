# mac-mini

Sets up the Mac mini as a computer dedicated to Infinitary work. It runs no self-hosted macOS runners. After the by-hand first steps below, one command takes the Mac to fully set up over SSH with Ansible, and the same command is safe to run again.

## What the deploy sets up

Run as the admin account, over SSH, by `ansible-playbook` (`scripts/playbook.ts` starts it):

| Step                     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sudoers                  | Writes the one sudoers file `/etc/sudoers.d/90-mac-mini-admin` (passwordless sudo for the admin account). It stays: the launcher that BACK-23 planned would have removed it for CI code, which no longer runs here. `verify` also reads the whole sudo policy for the admin (`sudo -l`, from `/etc/sudoers` and every file it includes) and fails if any rule but the deploy's lets the admin skip the password or a `Defaults` entry turns authentication off. It then checks, without removing anything on the Mac, that removing the deploy's file ends passwordless sudo: `files/sudo-policy-without.sh` confirms sudo reads that file, copies the rest of the policy to a temporary folder, each file under the name sudo reads it by (nix-darwin's file is a link into the Nix store, so its copy stays in the drop-in folder), has `visudo` parse the copy, and fails on any `NOPASSWD`, `!authenticate` or `exempt_group` left in it, or on a file of the copy it cannot read. PAM is not checked.                                                                                                                                                                                                                                                                                                                                                             |
| Xcode command line tools | Installs them with `softwareupdate`, with no window and no Apple Account. `verify` builds and runs a small C program with them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| SSH                      | Writes the admin's `authorized_keys` from the operator key list and the Mac-only key, then a drop-in that turns password and keyboard-interactive sign-in and root login off. `verify` reads sshd's settings for its own connection, as the admin and as root (`sshd -T -C`), so a `Match` block that turns one back on for them fails it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Settings                 | Computer name `Mac mini`, host name `mac-mini` (the 1Password item is `mac-mini` too), no sleep (`pmset sleep 0`, `disksleep 0`, `displaysleep 0`), restart after a power cut (`autorestart 1`). It first checks that the disk settings suit automatic login, and stops when they do not.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| macOS                    | Installs any pending macOS 27 update (needs the admin password on stdin; the install runs in the background and its exit status is read; Ansible then restarts the Mac, waits out the offline period, and checks that the update is gone). It stops rather than start its installer beside, or restart the Mac during, a `softwareupdate` it did not start; the next deploy finishes the restart. One file, `/var/log/mac-mini-softwareupdate.state`, holds the boot the install started under, the process that runs the installer and the installer's exit status. The deploy writes the boot and the process together once that process runs, and the process starts the installer only once the file names it. So a deploy that stopped at any point resumes: it waits for an install whose process still runs, restarts after one that finished without the password, and starts a failed one again. An install whose process is gone without an exit status has an unknown result and is never counted as installed. The deploy that sees one waits for any `softwareupdate` to end, then installs again while the update is listed, or stops and asks for a restart once the update is gone, because that install may still need one. A boot time that cannot be read stops the deploy before it uses or changes the file. Other major versions are left alone. |
| devtools                 | Clones [devtools](https://github.com/andrew-codes/devtools) and runs devtools' macOS setup for the `personal` profile, without its Mac App Store step (this Mac has no Apple Account) and answering its one prompt: Determinate Nix, nix-darwin, Homebrew (through nix-homebrew), the casks it lists, and Infinitary (its cask). A checkout with local changes is not pulled, and when setup would rewrite an edited `user` or `uid` line of its `flake.nix` for the admin account, the deploy stops before setup and keeps the edit. `verify` runs the admin's Node.js, Python and Go and fails one that is missing or that the admin's login shell finds anywhere but devtools' path for it (`~/.volta/bin/node`, and `/etc/profiles/per-user/<admin>/bin` for `python3` and `go`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Homebrew tools           | `brew bundle` from [`src/deployment/files/Brewfile`](src/deployment/files/Brewfile): Packer (HashiCorp's tap), QEMU, xz and swtpm, for the admin account's builds. The Brewfile is written to `~/.config/mac-mini`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Automatic login          | Sets up automatic login for the admin account and no other, so the Mac is ready after a restart; `verify` reads the setting.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Screen lock              | Keeps the Mac ready for remote use: sets andrew's own screen lock as `screen_lock_on` in `src/deployment/vars/main.yml` says, with `sysadminctl -screenLock`, which macOS 27 reads (the `com.apple.screensaver` defaults key is ignored there). Changing it needs the admin password, which the deploy passes on standard input from the app's Secrets, never as an argument. `verify` reads the lock delay with `sysadminctl -screenLock status`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Cleanup                  | Removes the CI accounts `backroom-ci` and `c4-ci` from earlier deploys: their sessions, their homes, their start-up items and automatic login when it names one of them. It refuses an administrator, the admin account and the admin account's number, and it never restarts the Mac.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Tailscale                | Installs Homebrew's `tailscale` formula and runs its daemon as a root LaunchDaemon, so the Mac answers before anyone signs in. It joins the tailnet as `mac-mini`, untagged, with the key from 1Password (`tailscale/auth-key`) read only while the Mac is not on the tailnet. Its key expiry is turned off in the admin console after the join (a crew step in the task's browser; verify fails while it is on). A daily root job updates the formula and keeps the previous copy when the new one does not connect.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Screen Sharing           | Limits Screen Sharing (VNC) to the admin account (SSH too: the account is the only member of both access groups), and stops with the clicks to make when Screen Sharing is off or macOS keeps the screen from it. A person switches it on in by-hand step 5. See below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Crew tools               | Installs and checks what crew tasks need and devtools does not set up: Corepack, Yarn, pnpm, goimports, and the Cypress and Playwright browsers. It starts Docker Desktop now and at every sign-in. See [Build tools for crew tasks](#build-tools-for-crew-tasks).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Tools for Unreal Engine  | Installs and checks the Epic Games Launcher, a Python with Pillow and NumPy, Xcode from an `.xip` file that is already on the Mac, and Xcode's Metal toolchain. It runs last. See [Tools for Unreal Engine](#tools-for-unreal-engine).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Infinitary is installed by devtools' cask in `/Applications`. The deploy joins the Mac to the tailnet, not to a first mate. A first mate on another computer that adds this Mac keeps its own copy of the app in Infinitary's data folder, apart from the cask's, and the Mac's background agent starts that copy ([Crew commit signing](#crew-commit-signing)). Join the Mac from Infinitary's Settings once `verify` passes.

## Commands

```bash
# Without the password: passwordless sudo is in place and no macOS update is pending.
yarn nx run mac-mini:deploy
# With the password: the app's Secrets starts this in the checkout's top folder, MAC_RUNNER_PASSWORD set.
apps/mac-mini/scripts/deploy.sh --host=<ipv4> --user=<name> --sshPublicKeysFile=<file of keys>
yarn nx run mac-mini:verify
```

All three read the Mac's address, the admin account and the operator keys the way the other computers do. The Mac's `authorized_keys` holds the operator keys and then the Mac-only key (a key the list repeats stays once), and `verify` expects exactly those keys:

| Value         | Option                               | 1Password fallback                                                                    |
| ------------- | ------------------------------------ | ------------------------------------------------------------------------------------- |
| Address       | `--host=<ipv4>`                      | `mac-mini/ip`                                                                         |
| Admin account | `--user=<name>`                      | `mac-mini/username`                                                                   |
| Operator keys | `--sshPublicKeysFile=<file of keys>` | `firstmate-vm/public`, the list firstmate uses                                        |
| Mac-only key  | none: always added                   | [`authorized-keys/firstmate.pub`](authorized-keys/firstmate.pub), firstmate's own key |
| Xcode archive | `--xcodeXip=<path on the Mac>`       | none: see [Tools for Unreal Engine](#tools-for-unreal-engine)                         |
| Password      | environment `MAC_RUNNER_PASSWORD`    | none: only the app's Secrets hands it over                                            |

Once [`set-up-firstmate-keys`](../../scripts/bin/home-ops-jobs.md#firstmates-own-keys) has saved `mac-mini-firstmate-ssh`, the list also ends with firstmate's own key for this Mac, limited to firstmate's address (`restrict,from="<firstmate-vm/ip>"`). A deploy stops when that item cannot be read, rather than removing the key. A deploy given `--sshPublicKeysFile` does not read the item: it keeps that line as the Mac already holds it, and adds none.

You may keep the password in your own vault (by-hand step 3), but no deploy reads it from there. The password is never an option or on a command line. Automatic login keeps one copy on the Mac, as macOS needs; no other step writes it to a file. The deploy uses it for automatic login and the screen lock, as sudo's password until the sudoers file exists (the first deploy), and as `softwareupdate`'s when a macOS update is pending. A deploy that needs it is started by the app's Secrets as `apps/mac-mini/scripts/deploy.sh` (the program the `deploy` target runs), in the checkout's top folder, with the same options and the password in `MAC_RUNNER_PASSWORD`. Secrets runs a private copy of the script from outside the checkout, so the script finds the checkout from the folder it starts in, never from its own location. It hands the password to the deploy on standard input and keeps it out of every other program's environment, even when a variable of the script's own name came in exported. Started through Nx, the script refuses a password, because Nx keeps it in its own environment and every task's. [`scripts/__tests__/canary.test.ts`](scripts/__tests__/canary.test.ts) runs that whole path with a fake password, through a local sshd to a stand-in sudo that refuses it, so nothing changes: sudo must receive it as its password, and no program's arguments, environment or output on the way may hold it. `--devtools=false` skips the long devtools step.

`verify` prints PASS or FAIL for each item and exits non-zero when any fails. It changes nothing (its compile check builds in a temporary folder it removes again) and needs no password.

## 1Password CLI

Deploy keeps a working `op`. If it is missing, Homebrew installs only the `1password-cli` cask.
Verify runs `op --version` in the admin account's login shell and reports PASS or FAIL.

With approval, run `yarn nx run mac-mini:deploy-part --part=op` from Andrew's MacBook Pro to install and check only the CLI.
It uses the existing SSH access and Homebrew, needs no admin password, and restarts nothing.
The part deploy requires direct SSH and the Mac's verified key in its existing per-address known hosts file. It refuses configured proxies and never changes that file.
It does not install the 1Password app, configure an account, or allow the Mac mini to run live Home Ops commands.

## Build tools for crew tasks

`tasks/parts/crew-tools.yml` installs the tools in the `crew_tools` list of `src/deployment/vars/main.yml`. Each entry has a check and an install command. Deploy installs a tool only when its check fails, and `verify` runs the same checks and reports PASS or FAIL for each one. A check downloads nothing and leaves Corepack's cache as it was. It runs in a temporary folder that is removed afterwards, also when the check runs out of time. The admin's login shell can name another cache folder for Corepack, Cypress or Playwright. The check and the install refuse a folder that is another one in each project, such as a relative path or Playwright's `0`.

| Tool                                                            | What it is for                                                                                                  |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Corepack, with its `yarn` and `pnpm` commands in `~/.local/bin` | Runs the release a project names in `packageManager`. Outside a project it runs Yarn 4 and pnpm 11.             |
| goimports (Homebrew)                                            | Formats Go code in projects that call it by name.                                                               |
| Cypress 16.1.0                                                  | The Cypress version `andrew-codes-site` pins.                                                                   |
| Chromium, WebKit and FFmpeg of Playwright 1.62.1                | The Playwright version `infinitary-apps` pins.                                                                  |
| Docker Desktop                                                  | devtools installs it. The start-up item `com.mac-mini.docker-desktop` opens it when the admin account signs in. |

Corepack runs Yarn because Volta does not read `packageManager`. Volta runs its one default Yarn in every project that carries no Yarn release. With 4.19.0 as that default, `yarn install --immutable` failed in ps5-mqtt, which pins 4.16.0, because Yarn wanted to change the lockfile.

Cypress's and Playwright's own commands are in `~/.local/share/mac-mini`. The checks ask them where their browsers are. Playwright deletes a browser when the copy of Playwright that installed it is gone, and npm can clear a copy that `npx` fetched.

One Docker engine serves every task on the Mac. A task uses the running engine and does not quit or restart Docker Desktop, because another task can be using it. Docker Desktop's engine needs a signed-in session. The Docker checks read Docker Desktop's own socket and the start-up item that macOS has loaded. Deploy loads the item again when it differs from the one in this repository. If the item is turned off, or launchd does not say, deploy leaves it as it is, stops and says so, and `verify` fails its row. If nobody is signed in, the deploy installs the other tools, then stops and says so.

These stay out of the deploy:

- Another Xcode than the one [Unreal Engine](#tools-for-unreal-engine) needs. The deploy keeps one version.
- What a project fetches for itself: its packages, a Yarn release it carries (`yarnPath`), another Cypress or Playwright version, and the FFmpeg encoder of `infinitary-apps`.
- What devtools sets up: Node.js, Go, `golangci-lint`, Chrome and Docker Desktop's installation.
- Playwright's Firefox. The build of Playwright 1.62.1 hangs at launch on macOS 27.3. The tests that use it run on hosted Linux.

When a project moves to a newer Cypress or Playwright, change its version in `src/deployment/vars/main.yml`.

With approval, run `yarn nx run mac-mini:deploy-part --part=crew-tools` to install and check only these tools.
It needs no admin password and restarts nothing. The connection rules of the 1Password CLI part apply to it too.

On firstmate the same part runs as the reviewed job `mac-mini:deploy-crew-tools`, and `mac-mini:verify` runs `verify`
([Home Ops jobs](../../scripts/bin/home-ops-jobs.md)). A job logs in with firstmate's own key and checks the Mac's host key
against the one in 1Password. It reads no SSH configuration of the account, and reads and writes no known hosts file of it.

## Tools for Unreal Engine

`tasks/parts/unreal-tools.yml` installs what a build with Unreal Engine 5.9 needs. `verify` runs the same checks and reports PASS or FAIL for each tool:

| Tool                                     | How it gets there                                                                                            | What the check proves                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Epic Games Launcher                      | Homebrew's `epic-games` cask. The launcher updates itself afterwards.                                        | An app that Epic signed is in `/Applications` or the admin's own `Applications` folder and holds its program.    |
| Python with Pillow and NumPy             | `pip`, into an environment of its own. See [Python for a project's scripts](#python-for-a-projects-scripts). | It imports both from its own folder, each in the version that `vars/main.yml` names.                             |
| Xcode, in the version of `xcode_version` | An `.xip` file from Apple that is already on the Mac                                                         | This version is in `/Applications` and selected. Its license is accepted and its first launch is done.           |
| Metal toolchain                          | `xcodebuild -downloadComponent MetalToolchain`, which needs no Apple Account                                 | The compiler builds a tiny shader. Xcode can call the toolchain installed while the compiler still does not run. |

Epic's upgrade to its new launcher moves the launcher from `/Applications` to the admin's own `Applications` folder. The deploy leaves it there, and installs the cask only when neither folder has the launcher.

Apple gives Xcode's `.xip` only to a signed-in Apple Account, so the deploy never downloads it. A person signs in to Apple in a browser, and that is all they do. The task that needs Xcode then downloads the file, copies it to the Mac and checks that both copies have the same SHA-256. It deploys with the file's path on the Mac (`--xcodeXip`). The path can hold letters, digits, dots, dashes, underscores and slashes. With approval, this command installs and checks only these tools:

```sh
yarn nx run mac-mini:deploy-part --part=unreal-tools --xcodeXip=<path on the Mac>
```

It needs no admin password and restarts nothing. The connection rules of the 1Password CLI part apply to it too.

The deploy, the full one included, needs the `.xip` only when this version of Xcode is missing, such as after a wipe. It then does these steps in order:

1. It stops unless Apple's standalone command line tools are there and their `python3` runs, because the Mac works with them while Xcode is replaced. The full deploy installs them.
2. It stops unless `pkgutil` says that Apple itself signed the file. A developer's signature is not enough.
3. It expands the file into a new folder in the admin's cache folder. It stops if the file holds another version. At the end it removes that folder.
4. It moves the old Xcode aside and puts the new one in `/Applications`. If that fails, the old one goes back and is selected again.
5. It accepts the license, does the first launch and then selects Xcode. In the other order, `git` and `python3` refuse to run for the whole Mac until the license is accepted.
6. It removes the old Xcode. A row of `verify` fails while one that a stopped deploy moved aside is left.

The deploy never changes or deletes the `.xip`. It refuses a path that leads through an app or a Python environment it is about to remove. Everything in that folder goes, and that includes a link on the way to the file. A second run changes nothing. If a run stops, the next one finishes what is left. The download of the Metal toolchain stops after 10 minutes (`metal_download_minutes`) and says so. Deploy again to try it once more.

A deploy that was killed leaves its folder in the cache folder. The name starts with `mac-mini-xcode.`. No later deploy removes it. The folder can hold the `.xip` or another file you need, so move those out first. Then delete the folder when no deploy runs.

To move to another Xcode, change `xcode_version` in `src/deployment/vars/main.yml` and deploy with the `.xip` of that version. The deploy replaces the old one. Unreal Engine 5.9.0 accepts Xcode 15.2.0 up to 27.9.0.

On firstmate the same part runs as the reviewed job `mac-mini:deploy-unreal-tools`. Its `--input` is the path of the `.xip` on the Mac, which the job always asks for. The job reads the file only when that Xcode is missing. Its receipt says which Xcode was there before and after, what the job changed, and at which step it stopped ([Home Ops jobs](../../scripts/bin/home-ops-jobs.md)).

### Python for a project's scripts

Scripts that need Pillow or NumPy must run with this `python3`:

```sh
~/.local/share/mac-mini/python/bin/python3 <script>
```

A script that starts `python3` by name finds the same one when that folder comes first on the path:

```sh
PATH="$HOME/.local/share/mac-mini/python/bin:$PATH" <command>
```

A plain `python3` in the admin's shell is devtools' own. It lies in the Nix store, where nothing can be added to it, so it imports neither package. The deploy makes a virtual environment on top of it and changes no other Python on the Mac. Both packages come from PyPI. The deploy ignores the settings of `pip` on the Mac and leaves nothing in its cache.

The versions are `pillow_version` and `numpy_version` in `src/deployment/vars/main.yml`. To move to another one, change it there and deploy. The deploy makes the environment again when it does not import both in these versions from its own folder, for example after devtools moved to a newer Python. Everything in the folder goes then, so install nothing else there and add a package to the deploy instead. If the folder is a link, the deploy removes only the link. If a folder on the way there from the home folder is a link, the deploy stops and removes nothing.

## Restricted repository access

The `repository` deploy part creates an ed25519 key on the Mac and installs Git LFS. It keeps the private key on the Mac, pins the saved windows-dev ED25519 host key, and configures only the repository account for `Host windows-dev`. The alias disables SSH connection reuse. Verification rejects an effective SSH proxy before a live connection. The repository path comes from the private `windows-dev/repository-path` setting. Its value has the form `git/<name>.git`. For that remote, setup installs Git LFS filters in a scoped Git configuration, requires pure SSH LFS and disables LFS multiplexing; other repositories keep their own LFS settings.

Run the part only after the Windows host public key file has been read from that computer. Pass the saved firstmate record with `--savedHostKeyFile`, the Windows public key file with `--windowsHostKeyFile`, and the restricted account with `--windowsUser`. The part compares the two keys and the approved fingerprint before it connects to the Mac. It never learns the host key from the network. The files are inputs on the computer running the deploy; the deploy does not save them in the repository. This part creates no Windows account or authorized key. A separate Windows setup follows before repository access can work.

On firstmate, a crew uses the reviewed jobs `mac-mini:deploy-repository` and `mac-mini:verify-repository`, each with approval. The deploy job takes two independently sourced, normalized host-key files; [Home Ops jobs](../../scripts/bin/home-ops-jobs.md#mac-mini-repository-host-keys) explains how to recreate and hand them over. Start each job through Infinitary Secrets with the launcher and its approved token:

```sh
scripts/bin/with-home-ops-secrets --revision <full-commit-id> --receipt <new-receipt-path> \
  --job mac-mini:deploy-repository --handed saved_host_key <saved-key-path> --handed windows_host_key <windows-key-path>
scripts/bin/with-home-ops-secrets --revision <full-commit-id> --receipt <new-receipt-path> \
  --job mac-mini:verify-repository --output <new-output-path>
```

The verify job prints the repository public-key fingerprint, or `ABSENT`, and SHA-256 readings of the SSH and Git settings outside the managed blocks. It then checks the Mac's key, SSH settings, host pin and Git LFS without changing them. Before the first setup it can report those readings and then fail because the key is absent. Neither job restarts the Mac. End-to-end checks after both deploys cover the Windows account's permissions and a clone.

With approval on the operator's Mac, `yarn nx run mac-mini:deploy-part --part=repository --savedHostKeyFile=<file> --windowsHostKeyFile=<file> --windowsUser=<account>` applies and checks this part. `yarn nx run mac-mini:deploy-part --part=verify-repository --windowsUser=<account>` checks it without changing it.

## Crew commit signing

The crew signs its commits on the Mac mini with a key of the Mac's own. The `mac-mini-crew-signing` 1Password item
holds it in `private-key` and its public half in `public-key`, and that public half is registered on GitHub as a signing
key. The full deploy reads neither field, so after a wipe restore the key with the signing part:

1. Finish the full deploy without `--sshPublicKeysFile`. The job logs in with firstmate's key, and only a full deploy
   that reads the key list from 1Password puts it in the Mac's `authorized_keys`. A deploy given a keys file keeps that
   line when the Mac already holds it and adds none, which leaves a wiped Mac without it.
2. A wiped Mac has a new host key, and a job trusts only the one saved in the `host-key` field of
   `mac-mini-firstmate-ssh`. Read the new key at the Mac's own console, compare it with what the Mac's address presents,
   and save it in that field in the 1Password app. Do not turn off the host key check, and do not make a new signing key.
3. Join the Mac to Infinitary again. The part takes the crew's Git from the app that joining sets up, and stops
   without it.
4. Restore the signing key:
   - On firstmate, run the reviewed job `mac-mini:deploy-crew-signing` ([Home Ops jobs](../../scripts/bin/home-ops-jobs.md)).
     Its receipt says `crew signing was already in place`, `crew signing was changed` when the key was written, or
     `crew signing key was already in place and its Git settings changed`. A Mac set up before the signer followed the
     checkout folder gets the last one on its first run. A job stops before it starts when the item or a field of it is
     missing or empty.
   - Elsewhere, run `yarn nx run mac-mini:deploy-part --part=crew-signing`.

The part never makes a key. It reads the item from the `home-ops` vault only and rejects another `OP_VAULT`. Before it
reaches the Mac, it checks that the private key is the half of `public-key`. It stops there for a key that cannot be
read, another key, or a missing `public-key`. Run outside a job, the part says so and leaves signing as it is when the
item or `private-key` is missing or empty. The key goes to the Mac over the deploy's secret pipe and is written with mode 600. The part
then makes and verifies commits in disposable repositories under both of Infinitary's folders, and removes them.

The signer is a block in `~/.gitconfig.local`, so Git reads it only while `~/.gitconfig` includes that file, which
devtools sets up. Git loads the crew signer for checkouts under `~/Library/Application Support/infinitary` or
`~/.config/infinitary`. The folder of the checkout decides: a linked worktree inside them signs with the crew key
wherever its main repository is, and one outside them signs as your own settings say. Other repositories keep their
personal signing settings.

The crew's Git must be 2.56 or later, the first with this condition. A crew shell on this Mac runs the Git inside the
copy of Infinitary that the Mac's background agent starts, which a first mate on another computer keeps in
Infinitary's own folder, apart from the app in `/Applications`. So at each run the part reads the agent file,
`~/Library/LaunchAgents/com.getinfinitary.infinitary.work.plist`, and looks that copy's Git up. It stops without
changing anything when the agent file is missing or does not name an app, or that Git is missing or does not read the
condition. A failure for the last says the version and folder of the Git it saw. An older Git on the same Mac, such as
the one Apple ships in `/usr/bin`, skips the condition, so commits made with it follow your own signing settings:
signed with your key, or not signed. To run the check without restoring a key, use `yarn nx run mac-mini:deploy-part
--part=crew-signing-verify`.

The part holds Git's `.gitconfig.local.lock` while it writes. If an interrupted run leaves that lock, check that no
Git config writer is active before removing it. A later run safely replaces the restricted
`.infinitary_crew_signing_ed25519.pending` staging file.

## Adding a deploy part

Add the task file under `src/deployment/tasks/parts/<name>.yml` and register its name in
`scripts/deploy-part.ts`. If the full deploy also needs it, import that same task file in `deploy.yml`.
Test the task list for the new part. Do not import any machine setup or macOS update tasks into a part.

## By-hand first steps, and after a wipe

Apple's first screens cannot be answered by Ansible, so a person at a display and keyboard does them once, and again after every wipe:

1. Connect the Mac to power and, by cable, to the network, with a display, keyboard and mouse. Press the power button.
2. Pick the language and region. At Accessibility, click Not Now. If it asks for Wi-Fi, click Other Network Options and choose the cable. If it offers to transfer data or use an iPhone, choose Set up as new.
3. Create the admin account with a strong password and save it in 1Password. At Apple Account, click Other Sign-In Options, then Sign in Later in Settings.
4. Agree to Apple's terms. Skip or turn off Location Services, Analytics, Screen Time, Siri and Apple Intelligence. At FileVault, choose what automatic login needs (the deploy checks it and says when it is wrong).
5. In System Settings, General, Sharing, turn on Remote Login. Note the address it shows. Click the info button beside Remote Login and make sure "Allow full disk access for remote users" is on. Then turn on Screen Sharing, click its info button, and under "Allow access for" choose "Only these users" with the admin account alone. Screen Sharing must be switched on here, see below.
6. In Terminal on the Mac, type this line, which authorises only firstmate's key (the `squ` filter keeps the account's other keys out): `mkdir .ssh; curl https://github.com/andrew-codes.keys | grep squ | tee .ssh/authorized_keys`. Exactly one line starting with `ssh-ed25519` must appear.
   After step 6 the by-hand part is over. The full deploy that follows is the operator's: `apps/mac-mini/scripts/deploy.sh` with the password from the app's Secrets, which replaces `authorized_keys` with the operator list and the Mac-only key. Pairing the Mac with Infinitary stays the captain's click in Settings. Every command that reaches the Mac directly (deploy, verify, the screen-sharing check, the restart check) runs from the operator's own laptop, the one whose `~/.ssh/mac-mini-<address>.known_hosts` holds the Mac's key, and a crew runs none of them. A crew can run the reviewed Mac mini jobs listed in [Home Ops jobs](../../scripts/bin/home-ops-jobs.md), on firstmate, each with its own approval. The tests that use a disposable local sshd run anywhere.

The deploy and `verify` keep the Mac's host key in `~/.ssh/mac-mini-<address>.known_hosts` of the computer that runs them, and refuse a different one, whatever that computer's ssh configuration says, because the deploy sends the admin password over that connection. When that file does not exist yet, they copy the Mac's record into it from `~/.ssh/mac-runner-<address>.known_hosts` if it has one, and otherwise from `~/.ssh/known_hosts`, together with any `@revoked` line of the file copied from that names the Mac's key, and never trust a key such a line revokes; only when neither holds a key the Mac may use do they remember the key it shows the first time, and ssh still refuses a revoked one then. A file that exists but holds no key for the address that it does not revoke, empty or unreadable included, stops them before any connection, so a key once kept is never learned again. Every connection, the first one and Ansible's reconnects included, is bound to the address given with `--host`: a `HostName`, `Port` or `HostKeyAlias` in the ssh configuration cannot point it at another machine, while a `ProxyJump` or `ProxyCommand` route for that address still carries it. Each connection checks only that one file: it ignores `~/.ssh/known_hosts` after that first copy, the global store, a `KnownHostsCommand`, DNS records and host certificates, and never lets the Mac add keys to the file. The first connection logs in with nothing, so no key or password reaches the Mac before its key is on record; the deploy stops before any login when the file still holds no record for the address. [`scripts/host-trust.ts`](scripts/host-trust.ts) lists the options. After a wipe the Mac has a new host key, so the operator forgets the old one in both places before the next run: `rm ~/.ssh/mac-mini-<address>.known_hosts` and `ssh-keygen -R <address>`.

## Screen Sharing and the missing monitor

Screen Sharing is on for the admin account only: the group `com.apple.access_screensharing` holds that one account. Connect from another Mac with Finder's Go, Connect to Server, `vnc://<address>`, and sign in as the admin account.

An Apple silicon Mac mini with no display attached makes a virtual display for the connection, at a low resolution by default. In the Screen Sharing app's Connection menu, View, Turn Dynamic Resolution On resizes it to the window, and High Performance mode (macOS 14 or newer on both Macs) gives a sharper picture. Automatic login brings up a desktop for Screen Sharing after a restart. A power cut or restart that it does not survive leaves the Mac at its login window: sign in through Screen Sharing, which reaches the login window too. Screen Sharing reaches the Mac at its tailnet address once the Mac has started. A monitor-less picture that is wrong or stays black is the sign that an HDMI dummy plug is needed.

macOS lets Screen Sharing read the screen and take clicks only when a person switches it on in System Settings. Turned on from the command line with `launchctl`, it answers on port 5900 and signs a viewer in, then sends no picture, and Apple's Screen Sharing app says it is not permitted. Apple's `kickstart` tool cannot turn Screen Sharing on since macOS 12.1, and Remote Management turned on with it is view-only. macOS keeps the grants in its privacy database, which System Integrity Protection lets no script write. The one way without a person is a device management (MDM) server's Enable Remote Desktop command on a supervised Mac, which this Mac does not use.

So the deploy never turns Screen Sharing on. It reads the privacy database, which SSH reaches through Remote Login's full disk access for remote users, and stops with the clicks when Screen Sharing is off or lacks either grant. When macOS refuses that read it names the full disk access setting, and for any other failed read it shows sqlite3's own error. `verify` fails in each case too. After a wipe the switch is by-hand step 5. On a Mac already deployed, plug in a display, keyboard and mouse, sign in as the admin, switch Screen Sharing off and on in System Settings, General, Sharing, keep "Only these users" with the admin alone, and unplug the display again.

## Nx targets

| Target        | What it does                                                                                                                                                                                                                                 |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deploy-part` | Runs one registered deployment or verification part without the full deploy.                                                                                                                                                                 |
| `deploy`      | Runs the deploy play against the Mac.                                                                                                                                                                                                        |
| `verify`      | Prints PASS or FAIL for each setting and tool.                                                                                                                                                                                               |
| `lint`        | `ansible-playbook --syntax-check` of the plays and of each deploy part.                                                                                                                                                                      |
| `test`        | Jest: the scripts, and `verify.yml` against recorded readings (it needs `ansible-playbook` to run). Tests that need macOS's own programs, such as its `visudo`, run on a Mac only and are skipped elsewhere, such as on the Linux CI runner. |

`deploy` is excluded from `yarn deploy/all`: it needs the Mac on and reachable, the admin password, and a person who started it on purpose. See [Deploy exclusions](../../README.md#deploy-exclusions).

## After the deploy: a person's steps

- Allow Local Network for Infinitary on the Mac: at the Mac, or in Screen Sharing, open System Settings, Privacy & Security, Local Network and switch Infinitary on. Only a person can switch it on, and until it is on Infinitary's tasks on the Mac cannot reach the local network.
- Turn off key expiry for `mac-mini` in Tailscale's admin console (the crew does this in the task's browser; `verify` fails while it is on).

## Not done here

Joining the Mac to Infinitary, later macOS updates by someone else, and the Local Network switch until a person turns it on.
