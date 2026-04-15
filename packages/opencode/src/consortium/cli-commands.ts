/**
 * CLI command definitions for Consortium auth and billing.
 *
 * Follows the OpenCode yargs-based `cmd()` pattern so these commands can be
 * registered as sub-commands of the consortium-code binary.
 *
 * Commands:
 *   consortium-code auth login   — authenticate with the Consortium server
 *   consortium-code auth logout  — remove stored credentials
 *   consortium-code auth status  — show current authentication state
 *   consortium-code billing status         — show tier, usage, spending cap
 *   consortium-code billing set-cap <amount> — set a spending cap
 */

import type { Argv } from "yargs"
import { cmd } from "@/cli/cmd/cmd"
import {
  consortiumAuth,
  readConsortiumCredentials,
  clearConsortiumCredentials,
  hasConsortiumCredentials,
} from "./auth"

// ---------------------------------------------------------------------------
// Defaults — overridable via environment variables
// ---------------------------------------------------------------------------

const SERVER_URL = process.env.CONSORTIUM_SERVER_URL ?? "https://api.consortium-servers.com"
const WEBAPP_URL = process.env.CONSORTIUM_WEBAPP_URL ?? "https://app.consortium.ai"

// ---------------------------------------------------------------------------
// Auth commands
// ---------------------------------------------------------------------------

export const AuthLoginCommand = cmd({
  command: "login",
  describe: "authenticate with the Consortium server",
  builder: (yargs: Argv) =>
    yargs.option("method", {
      describe: "authentication method",
      choices: ["web", "mobile"] as const,
      default: "web" as const,
    }),
  async handler(args) {
    const existing = await hasConsortiumCredentials()
    if (existing) {
      console.log("Already authenticated. Use 'auth logout' first to re-authenticate.")
      return
    }

    const method = args.method as "web" | "mobile"
    const result = await consortiumAuth({
      serverUrl: SERVER_URL,
      webappUrl: WEBAPP_URL,
      method,
    })

    if (!result) {
      process.exitCode = 1
    }
  },
})

export const AuthLogoutCommand = cmd({
  command: "logout",
  describe: "remove stored Consortium credentials",
  async handler() {
    const existing = await hasConsortiumCredentials()
    if (!existing) {
      console.log("Not currently authenticated.")
      return
    }

    await clearConsortiumCredentials()
    console.log("Logged out from Consortium.")
  },
})

export const AuthStatusCommand = cmd({
  command: "status",
  describe: "show current Consortium auth state",
  async handler() {
    const creds = await readConsortiumCredentials()
    if (!creds) {
      console.log("Not authenticated.")
      console.log('Run "consortium-code auth login" to authenticate.')
      return
    }

    console.log("Authenticated")
    console.log(`  Machine ID:  ${creds.machineId}`)
    console.log(`  Token:       ${creds.token.slice(0, 12)}...`)
  },
})

export const AuthCommand = cmd({
  command: "auth",
  describe: "manage Consortium authentication",
  builder: (yargs: Argv) =>
    yargs
      .command({ ...AuthLoginCommand, describe: "log in to Consortium" })
      .command({ ...AuthLogoutCommand, describe: "log out from Consortium" })
      .command({ ...AuthStatusCommand, describe: "show auth status" })
      .demandCommand(),
  async handler() {},
})

// ---------------------------------------------------------------------------
// Billing commands
// ---------------------------------------------------------------------------

export const BillingStatusCommand = cmd({
  command: "status",
  describe: "show billing tier, usage, and spending cap",
  async handler() {
    const creds = await readConsortiumCredentials()
    if (!creds) {
      console.log("Not authenticated. Run 'consortium-code auth login' first.")
      process.exitCode = 1
      return
    }

    try {
      const response = await fetch(`${SERVER_URL}/v1/billing/status`, {
        headers: { Authorization: `Bearer ${creds.token}` },
        signal: AbortSignal.timeout(10_000),
      })

      if (!response.ok) {
        if (response.status === 401) {
          console.log("Authentication expired. Please run 'consortium-code auth login' again.")
        } else {
          console.log("Failed to fetch billing status.")
        }
        process.exitCode = 1
        return
      }

      const data = (await response.json()) as any
      console.log("Billing Status")
      console.log(`  Tier:         ${data.tier ?? "unknown"}`)
      console.log(`  Usage:        $${(data.usage ?? 0).toFixed(2)}`)
      console.log(`  Spending Cap: ${data.spendingCap != null ? "$" + data.spendingCap.toFixed(2) : "none"}`)

      if (data.period) {
        console.log(`  Period:       ${data.period}`)
      }
    } catch {
      console.log("Failed to fetch billing status.")
      process.exitCode = 1
    }
  },
})

export const BillingSetCapCommand = cmd({
  command: "set-cap <amount>",
  describe: "set a monthly spending cap (in USD)",
  builder: (yargs: Argv) =>
    yargs.positional("amount", {
      describe: "spending cap in USD (e.g. 50)",
      type: "number",
      demandOption: true,
    }),
  async handler(args) {
    const creds = await readConsortiumCredentials()
    if (!creds) {
      console.log("Not authenticated. Run 'consortium-code auth login' first.")
      process.exitCode = 1
      return
    }

    const amount = args.amount as number
    if (isNaN(amount) || amount < 0) {
      console.log("Amount must be a non-negative number.")
      process.exitCode = 1
      return
    }

    try {
      const response = await fetch(`${SERVER_URL}/v1/billing/spending-cap`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${creds.token}`,
        },
        body: JSON.stringify({ cap: amount }),
        signal: AbortSignal.timeout(10_000),
      })

      if (!response.ok) {
        if (response.status === 401) {
          console.log("Authentication expired. Please run 'consortium-code auth login' again.")
        } else {
          console.log("Failed to set spending cap.")
        }
        process.exitCode = 1
        return
      }

      console.log(`Spending cap set to $${amount.toFixed(2)}.`)
    } catch {
      console.log("Failed to set spending cap.")
      process.exitCode = 1
    }
  },
})

export const BillingCommand = cmd({
  command: "billing",
  describe: "manage Consortium billing",
  builder: (yargs: Argv) =>
    yargs
      .command({ ...BillingStatusCommand, describe: "show billing status" })
      .command({ ...BillingSetCapCommand, describe: "set spending cap" })
      .demandCommand(),
  async handler() {},
})
