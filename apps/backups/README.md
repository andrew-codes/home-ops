# Backups

Installs the backup client on each personal computer listed in `backup/config`. The client copies the user's folders to
the NAS with rsync over SSH: an hourly scheduled task on Windows, and `Backup.app` on a Mac.

## Configuration

The scripts read three names from 1Password through the workspace configuration. `yarn nx g @ha/secrets:1password`
creates any item or field that is missing.

| Name                         | 1Password item and field        | What it holds                                                                         |
| ---------------------------- | ------------------------------- | ------------------------------------------------------------------------------------- |
| `backup/config`              | `backup`, `config`              | A JSON list of the computers to back up.                                              |
| `backup/ssh-key/private`     | `backup-ssh-key`, `private`     | The private key that logs in to the Macs. Read only when a Mac is in the list.        |
| `backup/nas/ssh-key/private` | `backup-nas-ssh-key`, `private` | The private key each computer logs in to the NAS with, installed as `~/.ssh/nas_rsa`. |

Each entry of `backup/config` has `ip`, `username` and `os` (`macOS` or `windows`). A Windows entry also needs
`password`, the account's password, which the deploy logs in with over WinRM. `profileName` is optional. It names the
user's folder that the backup copies, and the folder it goes to on the NAS, when that differs from `username`.

A key can be stored on one line with its line breaks written as `\n`. The Mac key must be in OpenSSH format
(`BEGIN OPENSSH PRIVATE KEY`), because Ansible loads it into its own ssh-agent, which accepts no other format. The deploy
stops before any play when it is not. To get a key out of a 1Password SSH Key item in that format, run
`op read "op://<vault>/<item>/private key?ssh-format=openssh"`.

## Requirements

- ansible-core 2.19 or later on the computer that runs the deploy, for the Mac play.
- [Platypus](https://sveinbjorn.org/platypus) on that computer when a Mac is in the list. `package` builds
  `Backup.app` with it, and it runs only on macOS.

## Nx targets

| Target    | What it does                                                                                         |
| --------- | ---------------------------------------------------------------------------------------------------- |
| `compile` | Writes each computer's backup script and launch files to `._dist`.                                   |
| `package` | Builds each Mac's `Backup.app` and copies each Windows computer's files to `._packaged`.             |
| `deploy`  | Runs `compile` and `package`, then the Windows or Mac play against each computer in `backup/config`. |
| `test`    | Runs the deploy script's tests. No computer or 1Password sign-in is needed.                          |

`deploy` is excluded from `yarn deploy/all` (see the `--exclude` flag in the root [`package.json`](../../package.json)
and [Deploy exclusions](../../README.md#deploy-exclusions)). It reaches laptops and desktops that are often off or
asleep, and any one of them fails the whole fan-out. Run `yarn nx run backups:deploy` when the clients need an update.
