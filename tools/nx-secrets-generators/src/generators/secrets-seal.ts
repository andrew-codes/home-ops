import { sealedOnePasswordConfiguration } from "@ha/configuration-1password"
import { Tree } from "@nx/devkit"
import { isEmpty, merge } from "lodash"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { env } from "node:process"
import { SecretsGeneratorSchema } from "./schema"

// kubeseal (strict scope) refuses a secret without a namespace.
const DEFAULT_NAMESPACE = "default"
const DEFAULT_DIRECTORY = "secrets"

// Where a sealed secret is written and which namespace it is sealed for, under
// ./infrastructure/<env>. A SealedSecret in a namespace that does not exist yet
// fails its whole Flux Kustomization, so a secret for a namespace that another
// Kustomization creates is written next to that Kustomization instead of into
// the shared secrets directory. The generator appends it to that directory's
// existing kustomization.yaml.
const SECRET_TARGETS: Record<string, { namespace: string; directory: string }> =
  {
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

// Thrown when a 1Password value cannot be sealed. The message names the field
// and never the value, because most values are secrets.
export class SecretValueError extends Error {}

// Thrown when kubeseal cannot seal a secret. It stops the run instead of
// skipping the secret: a run that skipped it and exited 0 would keep the old
// sealed file while the vault holds the new value, and a script calling the
// generator would carry on as if the new value were sealed. Nx writes no file
// when a generator throws, which the message relies on when it says no file
// changed.
class SealError extends Error {}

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
    throw new SealError(
      `kubeseal could not seal ${name}: ${reason}\n${sealedPath} was not updated, and the generator stopped without changing any file.`,
    )
  }
  return result.stdout
}

// A registered name belongs to the Kubernetes Secret named by its first path
// segment. Naming one is how a run reads none of the other secrets, so an
// unknown name is refused before anything is read.
const namesToSeal = (secret: string | undefined) => {
  const registered = sealedOnePasswordConfiguration.getNames()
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
// leaves the file as is when the resource is already listed.
const addKustomizationResource = (
  tree: Tree,
  kustomizationPath: string,
  resource: string,
) => {
  const current = tree.read(kustomizationPath)?.toString()
  if (current === undefined) {
    throw new Error(
      `${kustomizationPath} does not exist, so ${resource} cannot be added to it.`,
    )
  }
  const entry = `  - ${resource}`
  if (current.split("\n").some((line) => line.trim() === entry.trim())) {
    return
  }
  const resourcesBlock = /^resources:[ \t]*\n(?:[ \t]+- .*(?:\n|$))*/m
  const match = resourcesBlock.exec(current)
  if (!match) {
    throw new Error(`${kustomizationPath} has no resources list.`)
  }
  const block = match[0].endsWith("\n") ? match[0] : `${match[0]}\n`
  tree.write(kustomizationPath, current.replace(match[0], `${block}${entry}\n`))
}

export async function secretsSealGenerator(
  tree: Tree,
  options: SecretsGeneratorSchema,
) {
  env.ENV = options.env
  const onlySecret =
    options.target === "trivy-regcred" ? "regcred" : options.secret

  let secrets: Record<string, Record<string, string>> = {}
  for (const name of namesToSeal(onlySecret)) {
    const k8sSecretName = name.split("/").shift()
    const k8sKeyName = name.split("/").pop()
    if (!k8sSecretName || !k8sKeyName) {
      continue
    }
    const value = await sealedOnePasswordConfiguration.get(name)

    secrets = merge({}, secrets, {
      [k8sSecretName]: {
        [k8sKeyName]: value,
      },
    })
  }

  const infrastructureDir = `./infrastructure/${options.env}`
  const secretsDir = path.join(infrastructureDir, DEFAULT_DIRECTORY)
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
      try {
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
        if (directory !== DEFAULT_DIRECTORY || onlySecret !== undefined) {
          addKustomizationResource(
            tree,
            path.join(infrastructureDir, directory, "kustomization.yaml"),
            `${k8sName}-sealed.yaml`,
          )
        }
      } catch (error) {
        // A run of one Secret has nothing else to carry on with, and exiting 0
        // would read as sealed.
        if (
          k8sName === "regcred" ||
          onlySecret !== undefined ||
          error instanceof SecretValueError ||
          error instanceof SealError
        ) {
          throw error
        }
        console.error(`Error creating secret for ${k8sName}:`, error)
      }
    }
  }

  if (onlySecret !== undefined) {
    return
  }

  tree.write(
    path.join(secretsDir, "kustomization.yaml"),
    `resources:
${Object.keys(secrets)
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
