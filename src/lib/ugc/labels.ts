/**
 * Localized labels + icons for the precise UGC content types (client-safe).
 * Used by the admin queue (select options, row badges, per-row actions) and
 * by server-side removal notifications. Keep `ugc_type_*` message keys in
 * sync with `UGC_CONTENT_TYPES` in `./types`.
 */
import { m } from '$lib/paraglide/messages';
import type { UgcContentType, UgcKind } from './types';

export const UGC_TYPE_LABELS: Record<UgcContentType, () => string> = {
  shop_name: () => m.ugc_type_shop_name(),
  shop_address: () => m.ugc_type_shop_address(),
  shop_description: () => m.ugc_type_shop_description(),
  game_name: () => m.ugc_type_game_name(),
  game_version: () => m.ugc_type_game_version(),
  game_cost: () => m.ugc_type_game_cost(),
  game_description: () => m.ugc_type_game_description(),
  organization_description: () => m.ugc_type_organization_description(),
  post: () => m.ugc_type_post(),
  comment: () => m.ugc_type_comment(),
  delete_request: () => m.ugc_type_delete_request(),
  attendance_report: () => m.ugc_type_attendance_report(),
  user_name: () => m.ugc_type_user_name(),
  user_display_name: () => m.ugc_type_user_display_name(),
  bio: () => m.ugc_type_bio()
};

export const ugcTypeLabel = (type: UgcContentType): string => UGC_TYPE_LABELS[type]();

/** Localized labels for the coarse entity families (fallback noun). */
export const UGC_KIND_LABELS: Record<UgcKind, () => string> = {
  shop: () => m.ugc_kind_shop(),
  organization: () => m.ugc_kind_organization(),
  post: () => m.ugc_kind_post(),
  comment: () => m.ugc_kind_comment(),
  delete_request: () => m.ugc_kind_delete_request(),
  attendance_report: () => m.ugc_kind_attendance_report(),
  user: () => m.ugc_kind_user()
};

export const ugcKindLabel = (kind: UgcKind): string => UGC_KIND_LABELS[kind]();

/**
 * Noun for system removal messages: the precise per-field content type when
 * it was recorded, otherwise the coarse family (legacy notifications).
 */
export const ugcRemovalNoun = (type?: UgcContentType, kind?: UgcKind): string =>
  type ? ugcTypeLabel(type) : kind ? ugcKindLabel(kind) : '';

/**
 * Well-known audit-reason tokens (stored verbatim in `auditReason` and on
 * removal notifications) → localized display labels. Free-text reasons
 * (admin-entered notes, LLM prose) pass through `ugcReasonLabel` unchanged.
 */
const UGC_REASON_LABELS: Record<string, () => string> = {
  keyword_filter: () => m.ugc_reason_keyword_filter(),
  manual_removal: () => m.ugc_reason_manual_removal(),
  cached_verdict: () => m.ugc_reason_cached_verdict(),
  model_unavailable: () => m.ugc_reason_model_unavailable()
};

export const ugcReasonLabel = (reason: string | null | undefined): string =>
  (reason && UGC_REASON_LABELS[reason]?.()) || reason || '';

export const isKnownUgcReason = (reason: string | null | undefined): boolean =>
  !!reason && reason in UGC_REASON_LABELS;

/**
 * Compact display form of a model id (`@cf/qwen/qwen3.8-27b` → `qwen3.8-27b`).
 * Full id stays available as the badge tooltip.
 */
export const shortUgcModelName = (model: string | null | undefined): string => {
  if (!model) return '';
  const last = model.split('/').pop() ?? model;
  return last.replace(/^@?cf[-:]/, '') || model;
};

/**
 * Objective backend naming for Index-Translate-9B cache entries. The model id
 * suffix records which service served the request: `@official` (the model
 * vendor's official free API — the model itself is the vendor's and the free
 * tier is documented knowledge) or `@self-hosted` (the named self-hosted
 * instance, persisted from the Worker's `/v1/translate` `backendLabel` at
 * translation time); falls back to a generic label when unavailable.
 */
export const ugcBackendLabel = (
  model: string | null | undefined,
  selfhostInstanceLabel?: string | null
): string => {
  if (!model) return '';
  const at = model.lastIndexOf('@');
  const name = at > 0 ? model.slice(0, at) : model;
  const source = at > 0 ? model.slice(at + 1) : '';
  if (source === 'official') return `${name} · ${m.ugc_backend_official()}`;
  if (source === 'self-hosted') {
    return `${name} · ${selfhostInstanceLabel?.trim() || m.ugc_backend_selfhost_fallback()}`;
  }
  return model;
};

/**
 * Localized display label for an ISO 639-1 language code (e.g. `ko` →
 * `KO · 韩语` / `KO · Korean`), or a localized label for `'und'`.
 */
export const ugcLanguageLabel = (
  code: string | null | undefined,
  displayLocale: string
): string => {
  if (!code) return '';
  const normalized = code.trim().toLowerCase();
  if (!normalized) return '';
  if (normalized === 'und') return m.admin_ugc_source_lang_und();
  const upper = normalized.toUpperCase();
  try {
    const name = new Intl.DisplayNames([displayLocale], { type: 'language' }).of(normalized);
    if (name && name.toLowerCase() !== normalized) {
      return name;
    }
  } catch {
    // Fall back to the bare code when the runtime cannot name it.
  }
  return upper;
};

/** FontAwesome icon per precise content type (admin row badges). */
export const UGC_TYPE_ICONS: Record<UgcContentType, string> = {
  shop_name: 'fa-store',
  shop_address: 'fa-location-dot',
  shop_description: 'fa-align-left',
  game_name: 'fa-gamepad',
  game_version: 'fa-tag',
  game_cost: 'fa-coins',
  game_description: 'fa-align-left',
  organization_description: 'fa-graduation-cap',
  post: 'fa-file-lines',
  comment: 'fa-comment',
  delete_request: 'fa-trash-can',
  attendance_report: 'fa-user-clock',
  user_name: 'fa-at',
  user_display_name: 'fa-id-card',
  bio: 'fa-user-pen'
};

export const AUDIT_STATUSES: { value: string; label: string; color: string }[] = [
  { value: 'all', label: m.all_statuses(), color: '' },
  { value: 'pending', label: m.admin_ugc_status_pending(), color: 'info' },
  { value: 'queued', label: m.admin_ugc_status_queued(), color: 'secondary' },
  { value: 'pass', label: m.admin_ugc_status_pass(), color: 'success' },
  { value: 'review', label: m.admin_ugc_status_review(), color: 'warning' },
  { value: 'removed', label: m.admin_ugc_status_removed(), color: 'ghost' }
];

export const auditStatusColor = (status: string): string =>
  AUDIT_STATUSES.find((s) => s.value === status)?.color ?? 'ghost';

export const auditStatusLabel = (status: string): string =>
  AUDIT_STATUSES.find((s) => s.value === status)?.label ?? status;

export const TRANSLATION_STATUSES: { value: string; label: () => string }[] = [
  { value: 'all', label: () => m.admin_ugc_translation_status_all() },
  { value: 'untranslated', label: () => m.admin_ugc_translation_status_untranslated() },
  { value: 'partial', label: () => m.admin_ugc_translation_status_partial() },
  { value: 'translated', label: () => m.admin_ugc_translation_status_translated() },
  { value: 'queued', label: () => m.admin_ugc_translation_status_queued() }
];
