The isolated runner for reviewed home-ops jobs. It is the one place outside Andrew's MacBook Pro that will hold a 1Password token. Read [README.md](README.md) before changing anything here.

# Never Run `provision`, `deploy` Or Any Administrator Command From An Agent Session

`yarn nx run ops-runner:provision` and `yarn nx run ops-runner:deploy` create and configure the machine that holds the token. The token file, approvers and grants are for the runner's administrator only. Never add an agent key, agent forwarding, shared mount or CI job that reaches the VM. Validate with `yarn nx run ops-runner:test`, `test/deploy` and `lint`, which make no host contact.

# A Change To The Service Needs A New Recipe Digest

`src/recipe.json` pins the digest of `src/runner/*.mts`, and the runner refuses every job when it differs. README.md, "The recipe", gives the command.

# Run The Tests Through Nx Before Pushing

CI runs `yarn nx run ops-runner:test`. Yarn puts its module hooks in `NODE_OPTIONS`, and they stop Node from loading the `.mts` tests, so both test targets clear it. The service uses no packages, so it runs on the VM without them too. A direct `node --test` does not show what CI does.
