export interface SecretsGeneratorSchema {
  env: string
  secret?: string
  target?: "trivy-regcred"
}
