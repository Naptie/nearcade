<script lang="ts">
  /* eslint svelte/no-at-html-tags: "off" */
  import { resolve } from '$app/paths';
  import { m } from '$lib/paraglide/messages';
  import { formatDistance, formatDistanceToNow } from 'date-fns';
  import { getLocale } from '$lib/paraglide/runtime';
  import { formatChangelogDescription } from '$lib/utils/universities-clubs/changelog';
  import { formatShopChangelogDescription } from '$lib/utils/shops/changelog';
  import type { Activity } from '$lib/types';
  import T from '$lib/ugc/components/T.svelte';
  import type { UgcTranslationField } from '$lib/ugc/types';
  import { GAME_TITLES } from '$lib/constants';
  import { formatTime, escapeHtml, getDisplayName, getFnsLocale, getGameName } from '$lib/utils';
  import { watchUgcText } from '$lib/ugc/client';
  import { getActivityIcon } from '$lib/utils/activity-icons';

  const getShopDeleteRequestTargetName = (activity: Activity) => {
    if (activity.shopDeleteRequestType === 'photo') {
      return m.shop_photo_delete_request_target({ shopName: activity.shopName || '' });
    }

    return m.shop_delete_request_target({ shopName: activity.shopName || '' });
  };

  interface Props {
    activity: Activity;
  }

  let { activity }: Props = $props();

  const content = $derived(activity.commentContent || '');

  type TargetKey = 'shopName' | 'postTitle' | 'parentPostTitle' | 'targetTitle';
  // The target sits inside the {@html} sentence where <T> can't render, so
  // its translation is resolved here and spliced in instead. Every user-supplied\n  // name entering the sentence is escaped.
  const targetSource = $derived.by((): { key: TargetKey; field: UgcTranslationField } | null => {
    switch (activity.type) {
      case 'post':
        return { key: 'postTitle', field: 'post' };
      case 'comment':
      case 'reply':
        return { key: 'parentPostTitle', field: 'post' };
      case 'post_vote':
      case 'comment_vote':
        return { key: 'targetTitle', field: 'post' };
      case 'shop_comment':
      case 'shop_reply':
      case 'shop_comment_vote':
      case 'shop_delete_request_comment':
      case 'shop_delete_request_reply':
      case 'shop_delete_request_comment_vote':
      case 'shop_delete_request_vote':
      case 'shop_attendance':
      case 'attendance_report':
        return { key: 'shopName', field: 'shop_name' };
      default:
        return null;
    }
  });
  const targetOriginal = $derived(targetSource ? (activity[targetSource.key] ?? '') : '');
  let targetTranslation = $state<string | null>(null);
  $effect(() => {
    const source = targetSource;
    const original = targetOriginal;
    targetTranslation = null;
    if (!source || !original) return;
    return watchUgcText(original, source.field, (translated) => {
      targetTranslation = translated;
    });
  });
  const shownActivity = $derived(
    targetSource
      ? { ...activity, [targetSource.key]: escapeHtml(targetTranslation ?? targetOriginal) }
      : activity
  );
  const quoteField = $derived.by((): UgcTranslationField | null => {
    switch (activity.type) {
      case 'attendance_report':
        return 'attendance_report';
      case 'comment':
      case 'reply':
      case 'shop_comment':
      case 'shop_reply':
      case 'shop_delete_request_comment':
      case 'shop_delete_request_reply':
        return 'comment';
      default:
        return null;
    }
  });
  let attendanceSummary = $derived.by(() => {
    if (activity.type !== 'attendance_report' || !activity.attendanceReportGames) return '';

    const games = activity.attendanceReportGames
      .map((game) => {
        const title = GAME_TITLES.find((candidate) => candidate.id === game.gameId);
        return `${getGameName(title?.key) || game.name} (${game.currentAttendances})`;
      })
      .join(' · ');

    return m.activity_attendance_summary({
      total: activity.attendanceReportTotal ?? 0,
      games
    });
  });

  let { glyph, color } = $derived(getActivityIcon(activity));
  let iconColor = $derived(activity.isLive ? 'text-warning' : color);

  let text = $derived.by(() => {
    const authorName = `<a href="${resolve('/(main)/users/[id]', {
      id: `@${activity.targetAuthorName}`
    })}" class="hover:text-accent transition-colors">${escapeHtml(
      getDisplayName({
        name: activity.targetAuthorName,
        displayName: activity.targetAuthorDisplayName
      })
    )}</a>`;
    const targetTitle = targetTranslation ? ` title="${escapeHtml(targetOriginal)}"` : '';
    const targetName = `<a href="${link}"${targetTitle} class="text-accent hover:text-accent/80 font-medium transition-colors">${
      target
    }</a>`;

    switch (activity.type) {
      case 'post':
        return m.activity_created_post({ targetName });
      case 'comment':
        return m.activity_commented_on({ targetName });
      case 'reply':
        return m.activity_replied_to({
          authorName,
          targetName
        });
      case 'shop_comment':
        return m.activity_commented_on({ targetName });
      case 'shop_reply':
        return m.activity_replied_to({ authorName, targetName });
      case 'post_vote':
        return activity.voteType === 'upvote'
          ? m.activity_upvoted_post({ targetName })
          : m.activity_downvoted_post({ targetName });
      case 'comment_vote':
      case 'shop_comment_vote':
      case 'shop_delete_request_comment_vote':
        return activity.voteType === 'upvote'
          ? m.activity_upvoted_comment({
              authorName,
              targetName
            })
          : m.activity_downvoted_comment({
              authorName,
              targetName
            });
      case 'shop_delete_request_comment':
        return m.activity_commented_on({ targetName });
      case 'shop_delete_request_reply':
        return m.activity_replied_to({ authorName, targetName });
      case 'shop_delete_request_vote':
        return activity.shopDeleteRequestVoteType === 'favor'
          ? m.activity_voted_in_favor_of_delete_request({ targetName })
          : m.activity_voted_against_delete_request({ targetName });
      case 'changelog':
      case 'shop_changelog':
        return m.activity_contributed_to({ targetName });
      case 'university_join':
        return m.activity_joined_university({ targetName });
      case 'club_join':
        return m.activity_joined_club({ targetName });
      case 'club_create':
        return m.activity_created_club({ targetName });
      case 'attendance_report':
        return m.activity_reported_attendance({ targetName });
      case 'shop_attendance':
        return activity.isLive
          ? m.activity_currently_visiting_shop({ targetName })
          : m.activity_visited_shop({ targetName });
      default:
        return '';
    }
  });

  let link = $derived.by(() => {
    switch (activity.type) {
      case 'post':
        if (activity.universityId) {
          return resolve('/(main)/universities/[id]/posts/[postId]', {
            id: activity.universityId,
            postId: activity.postId || ''
          });
        } else if (activity.clubId) {
          return resolve('/(main)/clubs/[id]/posts/[postId]', {
            id: activity.clubId,
            postId: activity.postId || ''
          });
        }
        return '#';

      case 'comment':
      case 'reply':
        if (activity.universityId) {
          return (
            resolve('/(main)/universities/[id]/posts/[postId]', {
              id: activity.universityId,
              postId: activity.postId || ''
            }) + `?comment=${activity.commentId}`
          );
        } else if (activity.clubId) {
          return (
            resolve('/(main)/clubs/[id]/posts/[postId]', {
              id: activity.clubId,
              postId: activity.postId || ''
            }) + `?comment=${activity.commentId}`
          );
        }
        return '#';

      case 'shop_comment':
      case 'shop_reply':
      case 'shop_comment_vote':
        if (activity.shopId) {
          return (
            resolve('/(main)/shops/[id]', {
              id: activity.shopId.toString()
            }) + `?comment=${activity.commentId}`
          );
        }
        return '#';

      case 'shop_delete_request_comment':
      case 'shop_delete_request_reply':
      case 'shop_delete_request_comment_vote':
        if (activity.shopDeleteRequestId) {
          return (
            resolve('/(main)/shops/delete-requests/[id]', {
              id: activity.shopDeleteRequestId
            }) + `?comment=${activity.commentId}`
          );
        }
        return '#';

      case 'shop_delete_request_vote':
        if (activity.shopDeleteRequestId) {
          return resolve('/(main)/shops/delete-requests/[id]', {
            id: activity.shopDeleteRequestId
          });
        }
        return '#';

      case 'post_vote':
        if (activity.universityId) {
          return resolve('/(main)/universities/[id]/posts/[postId]', {
            id: activity.universityId,
            postId: activity.postId || ''
          });
        } else if (activity.clubId) {
          return resolve('/(main)/clubs/[id]/posts/[postId]', {
            id: activity.clubId,
            postId: activity.postId || ''
          });
        }
        return '#';

      case 'comment_vote':
        if (activity.universityId) {
          return (
            resolve('/(main)/universities/[id]/posts/[postId]', {
              id: activity.universityId,
              postId: activity.postId || ''
            }) + `?comment=${activity.commentId}`
          );
        } else if (activity.clubId) {
          return (
            resolve('/(main)/clubs/[id]/posts/[postId]', {
              id: activity.clubId,
              postId: activity.postId || ''
            }) + `?comment=${activity.commentId}`
          );
        }
        return '#';

      case 'changelog':
        if (activity.universityId) {
          return (
            resolve('/(main)/universities/[id]', {
              id: activity.universityId
            }) + `?entry=${activity.id}#changelog`
          );
        }
        return '#';

      case 'shop_changelog':
        if (activity.shopId) {
          return (
            resolve('/(main)/shops/[id]', {
              id: activity.shopId.toString()
            }) + `?entry=${activity.id}#changelog`
          );
        }
        return '#';

      case 'university_join':
        if (activity.joinedUniversityId) {
          return resolve('/(main)/universities/[id]', {
            id: activity.joinedUniversityId
          });
        }
        return '#';

      case 'club_join':
      case 'club_create':
        if (activity.clubId || activity.createdClubId) {
          const clubId = activity.clubId || activity.createdClubId || '';
          return resolve('/(main)/clubs/[id]', {
            id: clubId
          });
        }
        return '#';

      case 'shop_attendance':
      case 'attendance_report':
        if (activity.shopId) {
          return resolve('/(main)/shops/[id]', {
            id: activity.shopId.toString()
          });
        }
        return '#';

      default:
        return '#';
    }
  });

  let target = $derived.by(() => {
    const shown = shownActivity;
    switch (activity.type) {
      case 'post':
        return shown.postTitle || '';
      case 'comment':
      case 'reply':
        return shown.parentPostTitle || '';
      case 'shop_comment':
      case 'shop_reply':
      case 'shop_comment_vote':
        return shown.shopName || '';
      case 'post_vote':
      case 'comment_vote':
        return shown.targetTitle || '';
      case 'shop_delete_request_comment':
      case 'shop_delete_request_reply':
      case 'shop_delete_request_comment_vote':
      case 'shop_delete_request_vote':
        return getShopDeleteRequestTargetName(shown);
      case 'changelog':
        if (activity.changelogEntry) {
          return formatChangelogDescription(activity.changelogEntry, m);
        }
        return escapeHtml(activity.changelogTargetName || '');
      case 'shop_changelog':
        if (activity.shopChangelogEntry) {
          return formatShopChangelogDescription(activity.shopChangelogEntry, m);
        }
        return escapeHtml(activity.changelogTargetName || '');
      case 'university_join':
        return escapeHtml(activity.joinedUniversityName || '');
      case 'club_join':
        return escapeHtml(activity.joinedClubName || '');
      case 'club_create':
        return escapeHtml(activity.createdClubName || '');
      case 'shop_attendance':
      case 'attendance_report':
        return shown.shopName || '';
      default:
        return '';
    }
  });

  let context = $derived.by(() => {
    if (activity.type === 'attendance_report') return null;
    if (activity.universityName) {
      return activity.universityName;
    } else if (activity.clubName) {
      return activity.clubName;
    } else if (activity.shopName) {
      return activity.shopName;
    }
    return null;
  });
</script>

<div
  class="bg-base-100 hover:bg-base-200/50 flex items-start gap-3 rounded-lg p-3 transition {activity.isLive
    ? 'ring-warning hover:ring-warning/50 bg-linear-to-br from-orange-600/30 via-amber-600/30 to-yellow-500/30 ring-2 hover:from-orange-600/10 hover:via-amber-600/10 hover:to-yellow-500/10'
    : ''}"
>
  <!-- Activity Icon -->
  <div class="mt-1 shrink-0">
    <i class="{glyph} {iconColor}" aria-hidden="true"></i>
  </div>

  <!-- Activity Content -->
  <div class="min-w-0 flex-1">
    <div class="flex flex-col gap-1">
      <!-- Activity Description -->
      <div
        class="text-base-content/80 text-sm transition-colors"
        class:text-warning={activity.isLive}
      >
        {@html text}
      </div>

      {#if attendanceSummary}
        <div class="text-base-content/60 truncate text-xs" title={attendanceSummary}>
          {attendanceSummary}
        </div>
      {/if}

      <!-- Activity Preview for Comments and Replies -->
      {#if quoteField && content}
        <div class="text-base-content/60 truncate text-xs italic">
          "<T text={content} field={quoteField} excerpt />"
        </div>
      {/if}

      <!-- Shop Attendance Details -->
      {#if activity.type === 'shop_attendance'}
        <div class="text-base-content/60 text-xs">
          {#if activity.attendanceGames}
            <div class="mb-1">
              <i class="fa-solid fa-gamepad mr-1"></i>
              {activity.attendanceGames}
            </div>
          {/if}
          {#if activity.leaveAt}
            <div>
              <i class="fa-solid fa-clock mr-1"></i>
              {#if activity.isLive}
                {m.attendance_details_one_liner({
                  duration: formatDistanceToNow(activity.createdAt, {
                    locale: getFnsLocale(getLocale())
                  }),
                  leave: formatTime(activity.leaveAt)
                })}
              {:else}
                {formatDistance(activity.leaveAt, activity.createdAt, {
                  locale: getFnsLocale(getLocale())
                })}
              {/if}
            </div>
          {/if}
        </div>
      {/if}

      <!-- Context (University/Club/Shop) -->
      {#if context}
        <a
          href={activity.universityId
            ? resolve('/(main)/universities/[id]', { id: activity.universityId })
            : activity.clubId
              ? resolve('/(main)/clubs/[id]', { id: activity.clubId || '' })
              : activity.shopId
                ? resolve('/(main)/shops/[id]', { id: activity.shopId.toString() })
                : '#'}
          class="text-base-content/60 hover:text-accent flex w-fit items-center gap-1 text-xs transition-colors"
        >
          {#if activity.universityId}
            <i class="fa-solid fa-graduation-cap"></i>
          {:else if activity.clubId}
            <i class="fa-solid fa-users"></i>
          {:else}
            <i class="fa-solid fa-store"></i>
          {/if}
          {#if !activity.universityName && !activity.clubName}
            <T text={context} field="shop_name" />
          {:else}
            {context}
          {/if}
        </a>
      {/if}
    </div>
  </div>

  <!-- Timestamp -->
  <div class="shrink-0">
    <span class="text-base-content/50 text-xs">
      {formatDistanceToNow(activity.createdAt, {
        addSuffix: true,
        locale: getFnsLocale(getLocale())
      })}
    </span>
  </div>
</div>
