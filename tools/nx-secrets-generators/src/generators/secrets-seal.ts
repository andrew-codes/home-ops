import { sealedOnePasswordConfiguration } from "@ha/configuration-1password"
import { kubectl } from "@ha/kubectl"
import { Tree } from "@nx/devkit"
import { isEmpty, merge } from "lodash"
import path from "node:path"
import { env } from "node:process"
import { SecretsGeneratorSchema } from "./schema"

// A namespace is always passed explicitly because `kubectl create secret
// --dry-run=client` only fills one in from the current kubeconfig context, and
// kubeseal (strict scope) refuses a secret without one. Without it the
// generator fails on a machine with no context.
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
// secret, so the message shows it.
export const validateS3Url = (value: string) => {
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
      `The 1Password field velero/s3-url must be a URL with an https:// (or http://) scheme and a host, such as https://s3.us-west-000.backblazeb2.com, but it is "${value}".`,
    )
  }
  return value
}

// Velero reads its object store credentials as an AWS shared credentials file in
// the key `cloud`. 1Password holds the two values as separate fields, so the
// file is built here and sealed next to them.
export const withVeleroCloudCredentials = (kv: Record<string, string>) => {
  const cleaned: Record<string, string> = { ...kv }
  for (const field of VELERO_STRICT_FIELDS) {
    if (field in cleaned) {
      cleaned[field] = cleanStrictValue(`velero/${field}`, cleaned[field])
    }
  }
  if ("s3-url" in cleaned) {
    validateS3Url(cleaned["s3-url"])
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

  let secrets: Record<string, Record<string, string>> = {}
  for (const name of sealedOnePasswordConfiguration.getNames()) {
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

  const kube = kubectl(options.env)
  const infrastructureDir = `./infrastructure/${options.env}`
  const secretsDir = path.join(infrastructureDir, DEFAULT_DIRECTORY)
  for (const [k8sName, kv] of Object.entries(secrets)) {
    const { namespace, directory } = targetOf(k8sName)
    try {
      if (isEmpty(Object.keys(kv))) {
        console.debug(`No values found for ${k8sName}`)
        continue
      }

      let k8sSecret: string | null = null
      if (k8sName === "regcred") {
        k8sSecret = await kube.exec(
          `kubectl create secret docker-registry ${k8sName} --docker-server=${kv.server} --docker-username=${kv.username} --docker-email=${kv.email} --docker-password=${kv.password} --namespace ${namespace} --dry-run=client -o yaml`,
        )
      } else {
        const secretValues =
          k8sName === "velero" ? withVeleroCloudCredentials(kv) : kv
        const values = Object.entries(secretValues)
          .map(([k, v]) => `--from-literal='${k}=${v.replace(/\\n/g, "\n")}'`)
          .join(" ")

        if (isEmpty(values)) {
          console.debug(`No values found for ${k8sName}`)
          continue
        }
        k8sSecret = await kube.exec(
          `kubectl create secret generic ${k8sName} ${values} --namespace ${namespace} --dry-run=client -o yaml`,
        )
      }

      if (!k8sSecret) {
        console.debug(`No secret found for ${k8sName}`)
        continue
      }
      const sealedSecret = await kube.exec(
        `echo -n '${k8sSecret}' | kubeseal --format=yaml --cert=${path.join(__dirname, `../../../../resources/sealed-secrets/keys/${options.env}.pub`)}`,
      )

      tree.write(
        path.join(infrastructureDir, directory, `${k8sName}-sealed.yaml`),
        sealedSecret,
      )
      if (directory !== DEFAULT_DIRECTORY) {
        addKustomizationResource(
          tree,
          path.join(infrastructureDir, directory, "kustomization.yaml"),
          `${k8sName}-sealed.yaml`,
        )
      }
    } catch (error) {
      if (error instanceof SecretValueError) {
        throw error
      }
      console.error(`Error creating secret for ${k8sName}:`, error)
    }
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
