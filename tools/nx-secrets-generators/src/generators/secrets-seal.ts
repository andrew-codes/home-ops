import { sealedOnePasswordConfiguration } from "@ha/configuration-1password"
import { Tree } from "@nx/devkit"
import { isEmpty, merge } from "lodash"
import { spawnSync } from "node:child_process"
import { createHash, createPrivateKey, createPublicKey } from "node:crypto"
import path from "node:path"
import { env } from "node:process"
import { withKustomizationResource } from "./kustomization-resource"
import { SecretsGeneratorSchema } from "./schema"

// kubeseal (strict scope) refuses a secret without a namespace.
const DEFAULT_NAMESPACE = "default"
const DEFAULT_DIRECTORY = "secrets"
const ARC_APP_SECRET = "arc-github-app"

// Where a sealed secret is written and which namespace it is sealed for, under
// ./infrastructure/<env>. A SealedSecret in a namespace that does not exist yet
// fails its whole Flux Kustomization, so a secret for a namespace that another
// Kustomization creates is written next to that Kustomization instead of into
// the shared secrets directory. The generator appends it to that directory's
// existing kustomization.yaml.
const SECRET_TARGETS: Record<string, { namespace: string; directory: string }> =
  {
    [ARC_APP_SECRET]: {
      namespace: "arc-runners",
      directory: "arc",
    },
    "tailscale-operator-oauth": {
      namespace: "tailscale",
      directory: "tailscale-operator",
    },
    truenas: {
      namespace: "truenas-csi",
      directory: "truenas-csi",
    },
    "cloudflare-dns": {
      namespace: "cert-manager",
      directory: "cert-manager-issuers",
    },
    velero: {
      namespace: "velero",
      directory: "velero",
    },
    "velero-repo-credentials": {
      namespace: "velero",
      directory: "velero",
    },
  }

// Production values that 1Password does not hold, by the environment variable a
// run reads each from. A run that names the Secret needs the variable. A run of
// every Secret seals it when the variable is set, and otherwise leaves its sealed
// file as it is and listed.
export const ENVIRONMENT_SECRETS: Record<string, string> = {
  // The D1 Edit token of the nightly license database export
  // (deployments/production/license-db-backup), kept in Infinitary Secrets.
  "license-db-backup/api-token": "CLOUDFLARE_D1_EXPORT_TOKEN",
  // The read-only Backblaze key of that export's offsite check, kept in Infinitary Secrets.
  "license-db-backup-offsite/key-id": "LICENSE_BACKUP_B2_KEY_ID",
  "license-db-backup-offsite/application-key":
    "LICENSE_BACKUP_B2_APPLICATION_KEY",
  // The Atlassian API token of the Home Ops docs watch job
  // (deployments/production/docs-watch), the email it signs in with, and the
  // account a failing page is limited to.
  "docs-watch/email": "DOCS_WATCH_ATLASSIAN_EMAIL",
  "docs-watch/api-token": "DOCS_WATCH_ATLASSIAN_TOKEN",
  "docs-watch/owner-account-id": "DOCS_WATCH_OWNER_ACCOUNT_ID",
}

const firstFieldOf = (secret: string) =>
  Object.keys(ENVIRONMENT_SECRETS).find(
    (field) => field.split("/")[0] === secret,
  )

// Thrown when a 1Password value cannot be sealed. The message names the field
// and never the value, because most values are secrets.
export class SecretValueError extends Error {}

// The Velero fields that end up in a config file or a Helm value, where
// whitespace is always wrong. A value pasted into 1Password often carries a
// stray newline at either end, which silently shifts every later line of the
// credentials file. `repository-password` is left alone on purpose: trimming it
// would change the password of a kopia repository that may already exist.
const VELERO_STRICT_FIELDS = [
  "bucket",
  "s3-url",
  "region",
  "key-id",
  "application-key",
]

// Trims the whitespace around a value, and rejects it when nothing is left or
// when whitespace or a control character remains inside. A literal `\n` is read
// as the newline it becomes in the sealed value (see the seal loop), so it is
// trimmed and rejected like a real one.
export const cleanStrictValue = (field: string, value: string) => {
  const trimmed = value.replace(/\\n/g, "\n").trim()
  if (trimmed === "") {
    throw new SecretValueError(
      `The 1Password field ${field} is empty after trimming whitespace.`,
    )
  }
  const hasControl = [...trimmed].some((c) => {
    const code = c.charCodeAt(0)
    return code < 32 || code === 127
  })
  if (/\s/.test(trimmed) || hasControl) {
    throw new SecretValueError(
      `The 1Password field ${field} contains whitespace or a control character inside the value. Fix it in 1Password.`,
    )
  }
  return trimmed
}

// Velero rejects an s3-url that net/url cannot parse or that has no http(s)
// scheme, such as a bare `s3.us-west-000.backblazeb2.com`. The URL is not a
// secret, so the full run's message shows it. A run of one named Secret is
// read by people who may not see any vault value, so it asks for no value.
export const validateS3Url = (value: string, showValue = true) => {
  let parsed: URL | undefined
  try {
    parsed = new URL(value)
  } catch {
    parsed = undefined
  }
  if (
    !parsed ||
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    !parsed.hostname
  ) {
    throw new SecretValueError(
      `The 1Password field velero/s3-url must be a URL with an https:// (or http://) scheme and a host, such as https://s3.us-west-000.backblazeb2.com${showValue ? `, but it is "${value}"` : ""}.`,
    )
  }
  return value
}

// Velero reads its object store credentials as an AWS shared credentials file in
// the key `cloud`. 1Password holds the two values as separate fields, so the
// file is built here and sealed next to them.
export const withVeleroCloudCredentials = (
  kv: Record<string, string>,
  showUrl = true,
) => {
  const cleaned: Record<string, string> = { ...kv }
  for (const field of VELERO_STRICT_FIELDS) {
    if (field in cleaned) {
      cleaned[field] = cleanStrictValue(`velero/${field}`, cleaned[field])
    }
  }
  if ("s3-url" in cleaned) {
    validateS3Url(cleaned["s3-url"], showUrl)
  }
  const keyId = cleaned["key-id"]
  const applicationKey = cleaned["application-key"]
  if (!keyId || !applicationKey) {
    return cleaned
  }
  return {
    ...cleaned,
    cloud: `[default]\naws_access_key_id=${keyId}\naws_secret_access_key=${applicationKey}\n`,
  }
}

const base64 = (value: string) => Buffer.from(value, "utf8").toString("base64")

// The data of a kubernetes.io/dockerconfigjson Secret, as `kubectl create secret
// docker-registry` builds it.
const dockerConfig = (kv: Record<string, string>) => {
  // A blank one still seals, and then no image can be pulled with it.
  for (const field of ["server", "username", "password"]) {
    if (!kv[field]?.trim()) {
      throw new SecretValueError(`regcred/${field} is blank`)
    }
  }
  return JSON.stringify({
    auths: {
      [kv.server]: {
        username: kv.username,
        password: kv.password,
        email: kv.email,
        auth: base64(`${kv.username}:${kv.password}`),
      },
    },
  })
}

// 1Password keeps a text field on one line, so a key file pasted into one reads
// back with a space where each line break was. The listener reads the key with
// golang-jwt's ParseRSAPrivateKeyFromPEM, which needs the line breaks and an
// RSA key, so the key is rebuilt from its header, base64 body and footer. It is
// then parsed, so a key that is cut short, is not PEM or is not an RSA private
// key stops the run here instead of failing the listener's sign-in later. A
// readable RSA key that is not one of the App's still seals: only GitHub knows
// the App's keys, so the fingerprint printed is the one GitHub lists under the
// App's key pairs.
export const cleanGithubAppPrivateKey = (value: string) => {
  const field = `${ARC_APP_SECRET}/github_app_private_key`
  const pem =
    /^-----BEGIN ([A-Z0-9 ]+)-----([A-Za-z0-9+/=\s]+)-----END \1-----$/.exec(
      value.replace(/\\n/g, "\n").trim(),
    )
  if (!pem) {
    throw new SecretValueError(`${field} is not a PEM private key.`)
  }
  const lines = pem[2].replace(/\s/g, "").match(/.{1,64}/g) ?? []
  const key = `-----BEGIN ${pem[1]}-----\n${lines.join("\n")}\n-----END ${pem[1]}-----\n`
  let publicKey: Buffer
  try {
    const privateKey = createPrivateKey(key)
    if (privateKey.asymmetricKeyType !== "rsa") {
      throw new Error("not an RSA key")
    }
    publicKey = createPublicKey(privateKey).export({
      type: "spki",
      format: "der",
    })
  } catch {
    throw new SecretValueError(
      `${field} could not be read as an RSA private key.`,
    )
  }
  return {
    key,
    fingerprint: `SHA256:${createHash("sha256").update(publicKey).digest("base64")}`,
  }
}

// A blank GitHub App field still seals, and the runner scale set's listener
// then cannot sign in, so no job is picked up. Each value is checked as it will
// be sealed, with a literal `\n` read as the newline it becomes in the seal loop,
// so a value of only escaped newlines is refused too. The controller reads the
// installation ID with Go's strconv.ParseInt(value, 10, 64) and needs it above
// 0, and it uses both IDs as they are, so whitespace around them is dropped.
const MAX_INT64 = 2n ** 63n - 1n
const githubAppValues = (kv: Record<string, string>) => {
  const values: Record<string, string> = {}
  for (const field of [
    "github_app_id",
    "github_app_installation_id",
    "github_app_private_key",
  ]) {
    values[field] = kv[field]?.replace(/\\n/g, "\n").trim() ?? ""
    if (!values[field]) {
      throw new SecretValueError(`${ARC_APP_SECRET}/${field} is blank`)
    }
  }
  const installationId = values.github_app_installation_id
  if (
    !/^[0-9]+$/.test(installationId) ||
    BigInt(installationId) < 1n ||
    BigInt(installationId) > MAX_INT64
  ) {
    throw new SecretValueError(
      `${ARC_APP_SECRET}/github_app_installation_id is not a whole number from 1 to ${MAX_INT64}.`,
    )
  }
  const { key, fingerprint } = cleanGithubAppPrivateKey(
    kv.github_app_private_key,
  )
  console.info(`Sealing ${ARC_APP_SECRET} with the App key ${fingerprint}.`)
  return {
    ...kv,
    github_app_id: values.github_app_id,
    github_app_installation_id: installationId,
    github_app_private_key: key,
  }
}

const secretManifest = (
  name: string,
  namespace: string,
  data: Record<string, string>,
  type?: string,
) => ({
  apiVersion: "v1",
  kind: "Secret",
  metadata: { name, namespace },
  ...(type ? { type } : {}),
  data: Object.fromEntries(
    Object.entries(data).map(([key, value]) => [key, base64(value)]),
  ),
})

// The Secret goes to kubeseal on standard input, so no value is ever in a
// process's arguments, where any user of the machine could read it.
// What kubeseal writes to stderr is withheld, because it can repeat the values
// it was handed. Only its stdout, the sealed Secret, is kept.
// Nx writes no file when a generator throws, which the error relies on when it
// says no file changed.
const seal = (
  name: string,
  sealedPath: string,
  manifest: object,
  certificate: string,
) => {
  const result = spawnSync(
    "kubeseal",
    ["--format=yaml", `--cert=${certificate}`],
    { input: JSON.stringify(manifest), encoding: "utf8", env },
  )
  if (result.status !== 0) {
    const reason =
      (result.error as NodeJS.ErrnoException | undefined)?.code ??
      `exit status ${result.status}`
    throw new Error(
      `kubeseal could not seal ${name}: ${reason}\n${sealedPath} was not updated, and the generator stopped without changing any file.`,
    )
  }
  return result.stdout
}

// A registered name belongs to the Kubernetes Secret named by its first path
// segment. Naming one is how a run reads none of the other secrets, so an
// unknown name is refused before anything is read.
const namesToSeal = (secret: string | undefined, sealingEnv: string) => {
  // The CI cluster's seal holds only the App, and a production seal never
  // includes it, so neither key can open the other cluster's secrets.
  const registered = [
    ...sealedOnePasswordConfiguration.getNames(),
    ...Object.keys(ENVIRONMENT_SECRETS),
  ].filter((name) =>
    sealingEnv === "ci"
      ? name.split("/")[0] === ARC_APP_SECRET
      : name.split("/")[0] !== ARC_APP_SECRET,
  )
  if (secret === undefined) {
    return registered
  }
  const names = registered.filter((name) => name.split("/")[0] === secret)
  if (names.length === 0) {
    const known = [...new Set(registered.map((name) => name.split("/")[0]))]
    throw new Error(
      `No registered field belongs to a Secret named "${secret}". Registered Secrets: ${known.join(", ")}.`,
    )
  }
  return names
}

const targetOf = (k8sName: string) => {
  const target: { namespace: string; directory: string } | undefined =
    SECRET_TARGETS[k8sName]
  return (
    target ?? { namespace: DEFAULT_NAMESPACE, directory: DEFAULT_DIRECTORY }
  )
}

// Adds a resource to the resources list of an existing kustomization.yaml, and
// leaves the file as is when the resource is already listed. The owner password
// rotation checks its list with the same rule before it writes to 1Password.
const addKustomizationResource = (
  tree: Tree,
  kustomizationPath: string,
  resource: string,
) => {
  const updated = withKustomizationResource(
    kustomizationPath,
    tree.read(kustomizationPath)?.toString(),
    resource,
  )
  if (updated !== undefined) {
    tree.write(kustomizationPath, updated)
  }
}

export async function secretsSealGenerator(
  tree: Tree,
  options: SecretsGeneratorSchema,
) {
  if (options.env !== "production" && options.env !== "ci") {
    throw new Error(`Unknown sealing environment: ${options.env}.`)
  }
  env.ENV = options.env
  const onlySecret =
    options.target === "trivy-regcred" ? "regcred" : options.secret
  // CI seals only the App, into its own directory, and has no shared secrets
  // list.
  const sealsOne = onlySecret !== undefined || options.env === "ci"

  const infrastructureDir = `./infrastructure/${options.env}`
  const secretsDir = path.join(infrastructureDir, DEFAULT_DIRECTORY)

  let secrets: Record<string, Record<string, string>> = {}
  // Secrets left as they are, which the shared directory's list must still name.
  const unchanged: string[] = []
  for (const name of namesToSeal(onlySecret, options.env)) {
    const k8sSecretName = name.split("/").shift()
    const k8sKeyName = name.split("/").pop()
    if (!k8sSecretName || !k8sKeyName) {
      continue
    }
    const variable = ENVIRONMENT_SECRETS[name]
    // A Secret sealed with only some of its keys would replace the whole one in
    // the cluster, so one unset variable leaves all of it.
    const unset = Object.entries(ENVIRONMENT_SECRETS)
      .filter(
        ([field, one]) =>
          field.split("/")[0] === k8sSecretName && !env[one]?.trim(),
      )
      .map(([, one]) => one)
    let value: string
    if (variable === undefined) {
      value = await sealedOnePasswordConfiguration.get(
        name as Parameters<typeof sealedOnePasswordConfiguration.get>[0],
      )
    } else {
      if (unset.length > 0) {
        if (onlySecret !== undefined) {
          throw new SecretValueError(
            `Sealing ${k8sSecretName} needs the environment variable ${unset.join(" and ")}. No file changed.`,
          )
        }
        if (name === firstFieldOf(k8sSecretName)) {
          if (
            tree.exists(path.join(secretsDir, `${k8sSecretName}-sealed.yaml`))
          ) {
            unchanged.push(k8sSecretName)
          }
          console.info(
            `Left ${k8sSecretName} as it is: ${unset.join(" and ")} is not set.`,
          )
        }
        continue
      }
      value = env[variable]!.trim()
    }

    secrets = merge({}, secrets, {
      [k8sSecretName]: {
        [k8sKeyName]: value,
      },
    })
  }

  // Nothing in this loop catches an error, so any error stops the run before nx
  // writes a file. A run that went on and exited 0 would leave a sealed file
  // that holds an old value or that no kustomization.yaml lists, while a person
  // or a script calling the generator takes every value as sealed.
  for (const [k8sName, kv] of Object.entries(secrets)) {
    const trivyTarget = {
      namespace: "trivy-system",
      directory: "trivy-operator",
    }
    const targets =
      options.target === "trivy-regcred"
        ? [trivyTarget]
        : k8sName === "regcred" && options.env === "production"
          ? [targetOf(k8sName), trivyTarget]
          : [targetOf(k8sName)]
    for (const { namespace, directory } of targets) {
      if (isEmpty(Object.keys(kv))) {
        console.debug(`No values found for ${k8sName}`)
        continue
      }

      let manifest: object
      if (k8sName === "regcred") {
        manifest = secretManifest(
          k8sName,
          namespace,
          { ".dockerconfigjson": dockerConfig(kv) },
          "kubernetes.io/dockerconfigjson",
        )
      } else {
        const secretValues =
          k8sName === "velero"
            ? withVeleroCloudCredentials(kv, onlySecret === undefined)
            : k8sName === ARC_APP_SECRET
              ? githubAppValues(kv)
              : kv
        manifest = secretManifest(
          k8sName,
          namespace,
          Object.fromEntries(
            Object.entries(secretValues).map(([k, v]) => [
              k,
              v.replace(/\\n/g, "\n"),
            ]),
          ),
        )
      }

      const sealedPath = path.join(
        infrastructureDir,
        directory,
        `${k8sName}-sealed.yaml`,
      )
      const sealedSecret = seal(
        k8sName,
        sealedPath,
        manifest,
        path.join(
          __dirname,
          `../../../../resources/sealed-secrets/keys/${options.env}.pub`,
        ),
      )

      tree.write(sealedPath, sealedSecret)
      // A full run rewrites the shared directory's list below. A run of one
      // Secret must keep the other entries, so it only adds its own.
      if (directory !== DEFAULT_DIRECTORY || sealsOne) {
        addKustomizationResource(
          tree,
          path.join(infrastructureDir, directory, "kustomization.yaml"),
          `${k8sName}-sealed.yaml`,
        )
      }
    }
  }

  if (sealsOne) {
    return
  }

  tree.write(
    path.join(secretsDir, "kustomization.yaml"),
    `resources:
${[...Object.keys(secrets), ...unchanged]
  .filter(
    (k8sSecretName) => targetOf(k8sSecretName).directory === DEFAULT_DIRECTORY,
  )
  .map((k8sSecretName) => {
    return `  - ${k8sSecretName}-sealed.yaml`
  })
  .join("\n")}`,
  )
}

export default secretsSealGenerator
