# Docs watch

The CronJob `docs-watch` runs the [docs check](../../../scripts/bin/docs-check.py) on every edit published to the Home Ops Confluence space, by hand or by an agent, every 15 minutes. Flux deploys it from this folder.

## What a run does

- Reads the title, body, comments and attachments of every page and blog post that changed since it last passed. A change to the patterns, the private word list or the accepted files reads everything again.
- Reads the versions that were published and replaced between two runs. Such a version is alerted for an hour, and the page is left as it is.
- Checks the titles of folders, whiteboards, databases and embeds. The API gives no text of the last three, so a changed one is hidden until someone reads it.
- Sends one `docs_check_failing` series for each failing version to VictoriaMetrics.

It prints, stores and sends only IDs, version numbers, kinds and places, never page text.

## A page fails

The job saves the page's viewing settings, then limits viewing and editing to the owner and the job's own account. When the page passes, it gets the saved settings back, so a change made to them while it was hidden is undone.

1. Read the alert, which names the page ID, version and kind.
2. Run `scripts/bin/docs-check.py` on the page to see each place, then fix it.
3. The next run restores the page and resolves the alert.
4. The failed version is still in the page's history. Ask the owner before you delete it.

A whiteboard, database or embed: read it, then give it its viewing settings back by hand. It is hidden again the next time it changes.

## The run fails

The alerts are in [Home Ops docs check](../../base/alerting/README.md#home-ops-docs-check). The log names what could not be read. A run that cannot read the word list changes nothing.

## Configuration

`kustomization.yaml` sets the space to watch (`SPACE_KEY`), the private space that holds the word list and the accepted files (`WORD_LIST_SPACE`), the API address and the metrics store. To watch another space, change `SPACE_KEY` and give the job's account access to it.

The Secret `docs-watch` holds the account's email, its API token and the account a failing page is limited to. It is sealed with the variables set, as [Sealing secrets](../../../tools/nx-secrets-generators/README.md#sealing-secrets) says:

```sh
OP_VAULT=home-ops yarn nx g @ha/secrets:seal production --secret=docs-watch
```

The token is a scoped one. It expires within a year, and `DocsWatchRunFailed` fires when it does, with status 401 in the log.

## State

The volume `docs-watch-state` keeps what passed and the earlier viewing settings of each hidden page. If it is lost, the next run reads everything again, but it cannot give a hidden page its earlier settings back: set them by hand.

## Tests

`python3 scripts/tests/docs-watch.test.py` runs the job against a stand-in Confluence and metrics store on this computer.
