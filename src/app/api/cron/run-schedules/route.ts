import { NextResponse } from "next/server";
import { dispatchSchedules } from "@/domain/notification-schedules/worker";
import { dispatchReminders } from "@/domain/reminders/dispatcher";
import {
  dispatchAutoNotifications,
  dispatchLateChecklistAlert,
  dispatchDatedNotifications,
} from "@/domain/auto-notifications/engine";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Deux clés acceptées :
 *  1) CRON_SECRET (variable d'environnement) — Vercel Cron, GitHub Actions.
 *  2) Le jeton `cron_token` qui vit uniquement dans le Vault de la base
 *     Supabase. C'est la minuterie de la base (pg_cron + pg_net) qui
 *     l'envoie ; on le fait vérifier par la base elle-même via la fonction
 *     `verify_cron_token`, réservée au service role. Voir la migration
 *     0034_cron_token.sql.
 */
async function authorize(request: Request): Promise<boolean> {
  const header = request.headers.get("authorization") ?? "";

  const secret = process.env.CRON_SECRET;
  if (!secret) {
    logger.error("cron.misconfigured", { reason: "CRON_SECRET not set" });
  } else if (timingSafeEqual(header, `Bearer ${secret}`)) {
    return true;
  }

  if (!header.startsWith("Bearer ")) return false;
  const token = header.slice("Bearer ".length);
  if (token.length < 32 || token.length > 200) return false;

  try {
    const supabase = createAdminClient();
    const { data, error } = await supabase.rpc("verify_cron_token", {
      p_token: token,
    });
    if (error) {
      logger.error("cron.verify_token.failed", { error: error.message });
      return false;
    }
    return data === true;
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    logger.error("cron.verify_token.failed", { error: message });
    return false;
  }
}

/**
 * Endpoint combiné : exécute les planifications récurrentes ET les rappels
 * en un seul appel. Permet de n'utiliser qu'un seul cron Vercel.
 *
 * Pour des exécutions fréquentes (toutes les minutes), utilise un cron
 * externe gratuit (cron-job.org, UptimeRobot, GitHub Actions…) qui
 * appelle cet endpoint en GET/POST avec le header Authorization: Bearer <CRON_SECRET>.
 */
async function handle(request: Request) {
  if (!(await authorize(request))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const results: Record<string, unknown> = {};

  // 1. Planifications récurrentes
  try {
    results.schedules = await dispatchSchedules();
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    logger.error("cron.schedules.failed", { error: message });
    results.schedules = { ok: false, error: message };
  }

  // 2. Rappels par email (legacy)
  try {
    results.reminders = await dispatchReminders();
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    logger.error("cron.reminders.failed", { error: message });
    results.reminders = { ok: false, error: message };
  }

  // 3. Notifications automatiques superviseur (horaires saisonniers)
  try {
    results.autoNotifications = await dispatchAutoNotifications();
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    logger.error("cron.auto-notifications.failed", { error: message });
    results.autoNotifications = { ok: false, error: message };
  }

  // 4. Alerte retard checklist caissière (>1h après ouverture)
  try {
    results.lateChecklist = await dispatchLateChecklistAlert();
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    logger.error("cron.late-checklist.failed", { error: message });
    results.lateChecklist = { ok: false, error: message };
  }

  // 5. Notifications à dates spécifiques (recyclage, etc.)
  try {
    results.datedNotifications = await dispatchDatedNotifications();
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    logger.error("cron.dated-notifications.failed", { error: message });
    results.datedNotifications = { ok: false, error: message };
  }

  return NextResponse.json({ ok: true, ...results });
}

// Vercel Cron envoie GET. cron-job.org / GitHub Actions peuvent envoyer POST.
export async function GET(request: Request) {
  return handle(request);
}

export async function POST(request: Request) {
  return handle(request);
}
