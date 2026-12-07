import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { RevolutOptions } from "../providers/revolut/service"

type ProviderEntry = { resolve?: string; id?: string; options?: Record<string, unknown> }

/**
 * The Revolut provider options as written in medusa-config (payment module,
 * providers list), for the subscriber that runs outside the payment module.
 * Null when the provider is not configured.
 */
export const revolutOptions = (container: MedusaContainer): RevolutOptions | null => {
  const config = container.resolve(ContainerRegistrationKeys.CONFIG_MODULE) as { modules?: Record<string, { options?: { providers?: ProviderEntry[] } }> }
  const providers = config.modules?.payment?.options?.providers ?? []
  const entry = providers.find((p) => p.id === "revolut" || /medusa-plugin-revolut\/providers\/revolut/.test(p.resolve ?? ""))
  return entry?.options?.secret_key ? (entry.options as RevolutOptions) : null
}

/** Medusa's id of this provider: `pp_<provider identifier>_<id in medusa-config>`. */
export const REVOLUT_PROVIDER_ID = "pp_revolut_revolut"
