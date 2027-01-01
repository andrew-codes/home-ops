# Docs watch

The CronJob `docs-watch` runs the [docs check](../../../scripts/bin/docs-check.py) on every edit published to the Home Ops Confluence space, by hand or by an agent, within 15 minutes of publishing. Flux deploys it from this folder.

## What a run does

- Reads the title, body, comments and attachments of every page and blog post that changed since it last passed. An attachment's name or description counts. A change to the patterns, the private word list or the accepted files reads everything again.
- Then, after every current edit, reads the versions of pages, comments and attachments that were published and replaced between two runs, among those Confluence still lists, from the job's first run on. Such a version is alerted for an hour, and the page is left as it is. So is a failing title that was replaced before the job could read it again.
- Fails a page with more than 300 comments, replies included, since one run might never read them all.
- Checks the titles of folders, whiteboards, databases and embeds. The API gives no text of the last three, so each version of one fails until someone has read it.
- Sends a `docs_check_failing` series for each failing version to VictoriaMetrics as soon as it is found.

It prints, stores and sends only IDs, version numbers, kinds, places and keys, never page text.

It runs every 2 minutes and is stopped after 5 and a half, so that an edit reaches a phone within 15 even when it lands just after a run read its page: the rest of that run, the wait for the next, that run, and the rule. The push does not wait in an alert group. A read whose connection drops or times out is sent once more before it fails the run. So is a read that Confluence refuses with HTTP 429, too many requests, after the wait its `Retry-After` header names, or 5 seconds when it names none. All those waits in one run add up to 60 seconds at most, so several refused reads make a run at most a minute longer in waiting. A wait starts only when it and the 60 second timeout of the read after it, twice that for a download, end before the run's deadline, and the read after a wait is stopped when it takes longer than that as a whole. A name lookup still going then ends first, and nothing is sent after it. The job counts the deadline from the minute the CronJob scheduled the run for. That is never later than the real deadline and can be earlier, so a run that started late waits less or not at all. A run whose Job name holds no such minute, as one started by hand, or a minute still to come, does not wait. A read that stays refused fails the run, also where the job goes on without the answer. A write is never sent again. Neither is a read that Confluence refused for another reason, or a download that its media host refused. A stopped run keeps what it read, down to each attachment and old version, and fails. What it had already found to fail is hidden and alerted by then, as the job acts on a title, body, comment or attachment before it reads the next. The page it was reading is alerted as not read before a run's deadline, which by itself does not hide it, and read last. A page whose history a run did not finish is alerted the same way, as history that could not be checked. Either alert stays through failed runs until a run reads what was owed, or the page is confirmed to have left the space. A run sends every alert that is up again before it reads anything, so none runs out while Confluence cannot be read; the finding on a replaced version still ends after its hour.

## Something fails

The job saves the viewing settings, then limits viewing and editing to the owner and the job's own account. When a page, blog post or folder passes, it gets the saved settings back, and is hidden again if it was edited while that happened or the job cannot confirm the result. A restore that a killed run left unconfirmed is hidden again before the next run reads anything. It changes viewing settings only for content Confluence shows it in the watched space, and keeps the saved settings of content that has moved. A change made to the settings while content was hidden is undone. Showing it by hand does not pass it: the next run hides it again.

1. Read the alert, which names the content's ID, the item (the content itself, a comment or an attachment), that item's version and the kind.
2. Run `scripts/bin/docs-check.py` on the page to see each place, then fix it.
3. The next run restores the page and resolves the alert.
4. The failed version is still in the page's history. Ask the owner before you delete it.

**A whiteboard or database.** Read it. If it holds nothing sensitive, add the key from the alert, such as `review@0123456789abcdef`, as a line in the code block of the private page of accepted files. The key covers that version only. An alert that says there is no review key yet means the search is behind the page: wait for one that has a key. Then show it again yourself: the job cannot tell that it is still what you read. The log line `WAITING whiteboard <ID>` gives the earlier viewing settings to set.

**An embed.** Confluence has no viewing settings for one, so it stays visible and the alert says so. Remove it, or read it and add its key the same way.

**An attachment too large to read** (over 32 MiB, or an office file that unpacks to more). Open it, then accept its key the same way.

**Content that is no longer listed.** A restriction can take it out of the job's sight while readers still have it, so the run fails for anything the job read or hid that it no longer finds. It forgets a page on its own only when Confluence says the page was deleted or moved. Give the job sight of it again. Only once you know it was deleted or moved, add `gone@<ID>` to the same code block. The job ignores that line for content Confluence still shows it. A line counts for one removal: once the content is listed again, the job ignores the line until you remove it.

**Settings given back that could not be confirmed.** Earlier settings can leave the job's account unable to see the content, for example when it could only through a group it has left. The job hides the content again, or, where Confluence refuses that, keeps trying, and the run fails either way. Give the account back what let it see the content, and the next run restores it. Do not use `gone@<ID>` for content that is still there.

## The run fails

The alerts are in [Home Ops docs check](../../base/alerting/README.md#home-ops-docs-check). The log of the `docs-watch-*` pods, which `gcx` reads from VictoriaLogs, names what could not be read or changed. A run that cannot read the word list changes nothing, with one exception: before reading it, a run hides again any restore left unconfirmed, for content still in the watched space.

## The job's account

A service account that can open only the space it watches and the private space with the word list. It needs to view both, and to administer the watched space: without that it cannot change the viewing settings of a page whose editing is limited to others. It cannot see a page whose viewing is limited to others. One it read before fails the run, but it never learns of one that was limited that way from the start, so add the job's account whenever you limit who can view a page.

## Configuration

`kustomization.yaml` sets the space to watch (`SPACE_KEY`), the private space that holds the word list and the accepted files (`WORD_LIST_SPACE`), the API address and the metrics store. To watch another space, change `SPACE_KEY` and give the job's account access to it.

The Secret `docs-watch` holds the account's email, its API token and the account a failing page is limited to. It is sealed with the variables set, as [Sealing secrets](../../../tools/nx-secrets-generators/README.md#sealing-secrets) says:

```sh
OP_VAULT=home-ops yarn nx g @ha/secrets:seal production --secret=docs-watch
```

The token is a scoped one. It expires within a year, and `DocsWatchRunFailed` fires when it does, with status 401 in the log.

## State

The volume `docs-watch-state` keeps what passed and the earlier viewing settings of everything hidden. If it is lost, the next run reads everything again, but it cannot give a hidden page its earlier settings back: set them by hand.

## Tests

`python3 scripts/tests/auto-docs-watch.test.py` runs the job against a stand-in Confluence and metrics store on this computer.
