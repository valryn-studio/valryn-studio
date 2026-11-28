import { runModalPython } from "./modal-cli";

/**
 * What Modal's control plane says this workspace has spent so far this period.
 *
 * Every field here is read back from `ws.billing.summary()`. There is
 * deliberately no "remaining balance": Modal's summary does not report one, and
 * the previous version manufactured it by subtracting credits from a hardcoded
 * $30.00/month grant — a plan-specific constant baked into product code, shown
 * to the user as though it had been measured. On an account that grant does not
 * apply to, the header was simply wrong; on a paid account the same expression
 * collapsed to `$0.00`, which reads as "out of money" rather than "billing
 * normally". Same rule as the preflight report: never present what was not
 * measured.
 *
 * The dashboard remains where an invoice is reconciled. This is only enough to
 * put month-to-date spend beside the compute pill.
 */
export interface ModalBillingInfo {
  /** Usage accrued this period, before credits. */
  metered_cost: number;
  /** What Modal will actually charge, after credits and adjustments. */
  billed_cost: number;
  /** Credit applied against the metered total this period. */
  credits_applied: number;
  workspace?: string;
}

const PYTHON_BILLING_SCRIPT = `
import modal, json
try:
    ws = modal.Workspace.from_context()
    summary = ws.billing.summary()
    print(json.dumps({
        "ok": True,
        "metered_cost": float(summary.metered_cost),
        "billed_cost": float(summary.billed_cost),
        "credits_applied": abs(float(summary.adjustments.get('Credits', 0))),
        "workspace": getattr(ws, 'name', None)
    }))
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)}))
`;

/** Long enough that browsing the app never spawns a second interpreter. */
const CACHE_TTL_MS = 60_000;

let cachedBilling: { data: ModalBillingInfo; expiresAt: number } | null = null;

export async function getModalBilling(forceRefresh = false): Promise<ModalBillingInfo | null> {
  const now = Date.now();
  if (!forceRefresh && cachedBilling && cachedBilling.expiresAt > now) {
    return cachedBilling.data;
  }

  const res = await runModalPython(PYTHON_BILLING_SCRIPT, 10_000);
  if (!res.ok || !res.stdout) return null;

  try {
    const parsed = JSON.parse(res.stdout.trim());
    if (!parsed.ok) return null;
    const data: ModalBillingInfo = {
      metered_cost: parsed.metered_cost ?? 0,
      billed_cost: parsed.billed_cost ?? 0,
      credits_applied: parsed.credits_applied ?? 0,
      workspace: parsed.workspace,
    };
    cachedBilling = { data, expiresAt: now + CACHE_TTL_MS };
    return data;
  } catch {
    return null;
  }
}
