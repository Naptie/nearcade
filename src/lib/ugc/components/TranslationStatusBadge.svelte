<script lang="ts">
  import { m } from '$lib/paraglide/messages';
  import { getLocale } from '$lib/paraglide/runtime';
  import { UGC_LOCALES, type UgcHashTranslationSummary, type UgcLocale } from '../types';
  import { ugcLanguageLabel } from '../labels';

  let { translation }: { translation?: UgcHashTranslationSummary } = $props();

  const locales = $derived(translation?.locales ?? {});

  const cachedCount = $derived(
    UGC_LOCALES.filter((l) => locales[l] === 'translated' || locales[l] === 'skipped').length
  );
  const queuedCount = $derived(UGC_LOCALES.filter((l) => locales[l] === 'queued').length);
  const allCached = $derived(cachedCount >= UGC_LOCALES.length);

  const localeStateText = (locale: UgcLocale): string => {
    const state = locales[locale];
    if (state === 'translated') return m.admin_ugc_translation_locale_translated();
    if (state === 'skipped') return m.admin_ugc_translation_locale_skipped();
    if (state === 'queued') return m.admin_ugc_translation_locale_queued();
    return m.admin_ugc_translation_locale_none();
  };

  const summaryTooltip = $derived.by(() => {
    const parts: string[] = [];
    if (translation?.sourceLang) {
      parts.push(
        `${m.admin_ugc_source_lang()}: ${ugcLanguageLabel(translation.sourceLang, getLocale())}`
      );
    }
    for (const locale of UGC_LOCALES) {
      parts.push(`${locale.toUpperCase()}: ${localeStateText(locale)}`);
    }
    return parts.join(' · ');
  });

  const statusColor = $derived(
    queuedCount > 0 ? 'info' : allCached ? 'success' : cachedCount > 0 ? 'warning' : 'ghost'
  );

  const statusLabel = $derived(
    queuedCount > 0
      ? m.admin_ugc_translation_status_queued()
      : allCached
        ? m.admin_ugc_translation_status_translated()
        : cachedCount > 0
          ? m.admin_ugc_translation_status_partial()
          : m.admin_ugc_translation_status_untranslated()
  );
</script>

<div class="join" title={summaryTooltip}>
  <span class="badge badge-sm badge-soft join-item badge-{statusColor} gap-1">
    <i class="fa-solid {queuedCount > 0 ? 'fa-spinner fa-spin' : 'fa-language'} text-[0.65rem]"></i>
    {statusLabel}
  </span>
  {#if cachedCount > 0 || queuedCount > 0}
    {#each UGC_LOCALES as locale (locale)}
      {@const state = locales[locale]}
      {#if state}
        <span
          class="badge badge-sm badge-soft join-item font-mono text-[0.65rem] {state ===
          'translated'
            ? 'badge-success'
            : state === 'queued'
              ? 'badge-info'
              : 'badge-ghost opacity-70'}"
        >
          {locale.toUpperCase()}
        </span>
      {/if}
    {/each}
  {/if}
</div>
