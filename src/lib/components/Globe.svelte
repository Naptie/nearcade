<script lang="ts">
  import { base, resolve } from '$app/paths';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { onMount, untrack } from 'svelte';
  import { slide } from 'svelte/transition';
  import * as maplibregl from 'maplibre-gl';
  import 'maplibre-gl/dist/maplibre-gl.css';
  import '$lib/styles/maplibre.css';
  import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
  import cloudsTexture from '$lib/assets/globe/clouds.ktx2?url';
  import clouds4kTexture from '$lib/assets/globe/clouds_4k.ktx2?url';
  import dayMap4kTexture from '$lib/assets/globe/day_map_4k.ktx2?url';
  import dayMap8kTexture from '$lib/assets/globe/day_map_8k.ktx2?url';
  import nightLightsTexture from '$lib/assets/globe/nightlights.ktx2?url';
  import nightLights4kTexture from '$lib/assets/globe/nightlights_4k.ktx2?url';
  import normalMap4kTexture from '$lib/assets/globe/normal_map_4k.ktx2?url';
  import specularMapTexture from '$lib/assets/globe/specular_map.ktx2?url';
  import specularMap4kTexture from '$lib/assets/globe/specular_map_4k.ktx2?url';
  import { SvelteMap } from 'svelte/reactivity';
  import { SvelteURLSearchParams } from 'svelte/reactivity';
  import { m } from '$lib/paraglide/messages';
  import { emptyShopFilterState, type ShopFilterState } from '$lib/schemas/shop-filter';
  import { countActiveFilters, serializeShopFilterState } from '$lib/utils/shops/filter';
  import { getLocale } from '$lib/paraglide/runtime';
  import {
    EMPTY_REGION_LABEL_INDEX,
    mergeRegionLabelIndexes,
    regionLabelIndexFromChain,
    type RegionLabelIndex
  } from '$lib/regions/labels';
  import type { AddressRegionEntry } from '$lib/regions/types';
  import { hasBoundPhone } from '$lib/utils';
  import { phoneRequiredToast } from '$lib/notifications/phone-required';
  import ShopCard from '$lib/components/ShopCard.svelte';
  import Drawer from '$lib/components/Drawer.svelte';
  import ShopFilterPanel from '$lib/components/ShopFilterPanel.svelte';
  import { viewport } from '$lib/utils/viewport.svelte';
  import { isTouchscreen, getCachedLocation } from '$lib/utils';
  import { orpc } from '$lib/api/client';
  import { getIpOrigin, convertCoordinates } from '$lib/utils/index.client';
  import { fromPath } from '$lib/utils/scoped';
  import type { GlobeShop } from '$lib/types';
  import {
    GlobeVisualsLayer,
    DEFAULT_CLOUD_SHADOW_OPACITY,
    type GlobeLayerName
  } from '$lib/utils/globe/visuals';
  import { FpsMonitor, runGlobeBenchmark, type BenchmarkResult } from '$lib/utils/globe/benchmark';
  import { type ThemeMode } from '$lib/utils/theme';
  import { createMapLibreAdapter, type UnifiedGeoAdapter } from 'unified-geo-client/maplibre';

  maplibregl.setWorkerUrl(workerUrl);

  // ---- Props ----
  type Props = {
    mode: 'landing' | 'fullscreen';
    /**
     * The filter resolved from the URL by the server load, legacy `region`
     * parameter included. Handed over ready to use so the client never has to
     * re-derive filter semantics from query parameters.
     */
    initialFilter?: ShopFilterState | null;
    /** Localized names and ancestor chains for `initialFilter.regions`. */
    initialRegionIndex?: RegionLabelIndex;
  };
  let { mode, initialFilter = null, initialRegionIndex }: Props = $props();

  // ---- Imperative visual mode ----
  // Use direct DOM manipulation instead of reactive state to avoid Svelte's
  // expensive flush cycle (~400ms) when the visual mode changes.
  // The sidebar, bottom gradient, etc. are shown/hidden via getElementById.
  let visualModeTimer: ReturnType<typeof setTimeout> | null = null;

  // Holds the landing-mode scroll-sync function once the map is mounted, so
  // mode transitions can re-assert gradient opacity after !important CSS
  // overrides are removed (see pollMode landing branch).
  let syncGradientToScrollRef: (() => void) | null = null;

  // ---- Globe layer/source IDs ----
  const SHOPS_SOURCE_ID = 'shops';
  const SHOPS_LAYER_ID = 'shops-circles';
  const SHOPS_ACTIVE_LAYER_ID = 'shops-circles-active';
  const SHOPS_PINNED_LAYER_ID = 'shops-circles-pinned';
  const SHOPS_NAME_LAYER_ID = 'shops-names';
  const FONT_STACK = ['Sora Regular', 'Noto Sans CJK SC Regular'];

  const LANDING_ZOOM = 3.2;
  const LANDING_PITCH = 15;
  const LANDING_BEARING = 10 + Math.random() * 10;
  const LANDING_ROTATION_SPEED = 0.03; // degrees per second
  const LANDING_LONGITUDE = 80; // starting longitude
  const LANDING_LATITUDE = 15; // starting latitude
  const VISUAL_TEXTURE_TRANSCODER_PATH = `${base}/globe/basis/`;
  const VISUAL_TEXTURE_HIGH_RES_PREFETCH_ZOOM = 3.3;
  const VISUAL_TEXTURE_HIGH_RES_SWAP_ZOOM = 3.5;
  const VISUAL_TEXTURE_HIGH_RES_RELEASE_ZOOM = 3.0;
  /**
   * Cap the rendering resolution on high-DPR devices. Modern phones report 2.5x–3x
   * DPR, which makes the full-screen globe render several times more pixels than
   * necessary and is a major source of heat and battery drain.
   */
  const GLOBE_MAX_PIXEL_RATIO = 2;
  const getGlobePixelRatio = () => Math.min(window.devicePixelRatio || 1, GLOBE_MAX_PIXEL_RATIO);

  // MapLibre and Three.js share one context. MSAA is selected at context
  // creation and adds substantial fill cost during fast camera motion.
  const getCanvasContextAttributes = (): maplibregl.MapOptions['canvasContextAttributes'] => ({
    antialias: false,
    powerPreference: 'high-performance'
  });

  type EnsureMapLayersOptions = {
    deferVisuals?: boolean;
  };

  const VISUAL_TEXTURE_URLS = {
    low: {
      cloud: clouds4kTexture,
      nightLights: nightLights4kTexture,
      specular: specularMap4kTexture,
      normal: normalMap4kTexture,
      dayMap: dayMap4kTexture
    },
    high: {
      cloud: cloudsTexture,
      nightLights: nightLightsTexture,
      specular: specularMapTexture,
      normal: normalMap4kTexture,
      dayMap: dayMap8kTexture
    }
  };

  const DENSITY_COLOR_EXPR: maplibregl.ExpressionSpecification = [
    'match',
    ['get', 'density'],
    1,
    '#22c55e',
    2,
    '#eab308',
    3,
    '#f97316',
    4,
    '#ef4444',
    '#6b7280'
  ];

  // ---- Map state ----
  let mapContainer = $state<HTMLDivElement | undefined>();
  let map = $state<maplibregl.Map | undefined>();
  let navigationControl: maplibregl.NavigationControl | null = null;
  let currentLocale = $derived(getLocale());
  let currentTheme = $state<ThemeMode>('light');
  let isMapStyleLoading = $state(false);
  let visualsLayer: GlobeVisualsLayer | null = null;
  let dayMapLayer: GlobeVisualsLayer | null = null;
  let viewTime = $state(new Date());
  let labelLayersEnabled = $state(false);

  // ---- Dev-only performance monitoring ----
  let sidebarEnabled = $state(true);
  let fpsMonitor: FpsMonitor | null = $state(null);
  let currentFps = $state(0);
  let avgFps = $state(0);
  let benchmarkRunning = $state(false);
  let benchmarkProgress = $state(0);
  let benchmarkResult: BenchmarkResult | null = $state(null);
  let benchmarkAbortController: AbortController | null = null;
  let startBenchmark: (() => void) | null = null;
  let stopBenchmark: (() => void) | null = null;

  // ---- Shop location pick mode ----
  let shopLocationPickMode = $state(false);
  let pendingShopCoords = $state<{ lat: number; lng: number } | null>(null);
  let shopPickMarker: maplibregl.Marker | null = null;

  // ---- Globe feature settings ----
  type GlobeFeatureSettings = {
    visualLayers: {
      specular: boolean;
      nightLights: boolean;
      atmosphere: boolean;
      clouds: boolean;
      cloudShadows: boolean;
      cloudShadowOpacity: number;
      dayMap: boolean;
    };
    mapOverlays: {
      shopMarkers: boolean;
    };
  };

  let globeFeatureSettings = $state<GlobeFeatureSettings>({
    visualLayers: {
      specular: true,
      nightLights: true,
      atmosphere: true,
      clouds: true,
      cloudShadows: true,
      cloudShadowOpacity: DEFAULT_CLOUD_SHADOW_OPACITY,
      dayMap: true
    },
    mapOverlays: {
      shopMarkers: true
    }
  });

  const updateGlobeFeatureSettings = (
    update: (current: GlobeFeatureSettings) => GlobeFeatureSettings
  ) => {
    globeFeatureSettings = update(globeFeatureSettings);
  };

  const globeFeatureSettingsKey = $derived(
    JSON.stringify({
      shopMarkers: globeFeatureSettings.mapOverlays.shopMarkers
    })
  );

  const globeVisualSettingsKey = $derived(
    JSON.stringify({
      specular: globeFeatureSettings.visualLayers.specular,
      nightLights: globeFeatureSettings.visualLayers.nightLights,
      atmosphere: globeFeatureSettings.visualLayers.atmosphere,
      clouds: globeFeatureSettings.visualLayers.clouds,
      cloudShadows: globeFeatureSettings.visualLayers.cloudShadows,
      cloudShadowOpacity: globeFeatureSettings.visualLayers.cloudShadowOpacity,
      dayMap: globeFeatureSettings.visualLayers.dayMap
    })
  );

  // ---- Auto-rotation ----
  let animationFrameId: number | null = null;
  let lastFrameTime = 0;
  const ROTATION_FPS_CAP = 30;
  const ROTATION_FRAME_MS = 1000 / ROTATION_FPS_CAP;
  let lastRotationTime = 0;

  const startAutoRotation = () => {
    if (animationFrameId !== null) return;
    lastFrameTime = performance.now();
    lastRotationTime = 0;
    const rotate = (timestamp: number) => {
      const instance = map;
      if (!instance || mode !== 'landing') {
        animationFrameId = null;
        return;
      }
      if (timestamp - lastRotationTime < ROTATION_FRAME_MS) {
        animationFrameId = requestAnimationFrame(rotate);
        return;
      }
      const dt = (timestamp - lastFrameTime) / 1000;
      lastFrameTime = timestamp;
      lastRotationTime = timestamp;
      const center = instance.getCenter();
      center.lng = (center.lng + LANDING_ROTATION_SPEED * dt * 60) % 360;
      instance.setCenter(center);
      animationFrameId = requestAnimationFrame(rotate);
    };
    animationFrameId = requestAnimationFrame(rotate);
  };

  const stopAutoRotation = () => {
    if (animationFrameId !== null) {
      cancelAnimationFrame(animationFrameId);
      animationFrameId = null;
    }
  };

  // ---- Landing-mode interaction policy ----
  // In landing mode the globe is a decorative background: gestures that would
  // conflict with normal page usage (mouse wheel scroll, pinch/dbl-click zoom,
  // keyboard) are disabled so the page scrolls natively. Drag-panning stays
  // enabled to preserve the tactile globe interaction, while one-finger touch
  // drag is coasted so mobile users can still scroll the page over the globe.
  const applyLandingInteractionMode = (instance: maplibregl.Map, m: 'landing' | 'fullscreen') => {
    if (m === 'landing') {
      instance.scrollZoom.disable();
      instance.boxZoom.disable();
      instance.keyboard.disable();
      instance.doubleClickZoom.disable();
      instance.touchZoomRotate.disable();
      instance.touchPitch.disable();
      instance.dragRotate.disable();
      instance.dragPan.enable();
    } else {
      instance.scrollZoom.enable();
      instance.boxZoom.enable();
      instance.keyboard.enable();
      instance.doubleClickZoom.enable();
      instance.touchZoomRotate.enable();
      instance.touchPitch.enable();
      instance.dragRotate.enable();
    }
  };

  // ---- Shop data state ----
  type GlobeMarker = {
    id: number;
    name: string;
    lng: number;
    lat: number;
    density: number;
  };

  type ShopEntry = {
    id: number;
    name: string;
    location: { latitude: number; longitude: number };
    density: number;
  };

  type GlobeMarkersResponse = { shops: GlobeMarker[] };

  let markers = $state<ShopEntry[] | null>(null);
  const markerLookup = new SvelteMap<string, ShopEntry>();
  let shops = $state<ShopEntry[] | null>(null);
  const shopDetailsCache = new SvelteMap<number, GlobeShop>();
  let allDetailsLoaded = $state(false);
  let sidebarDetailsRequestId = 0;
  let sidebarOrigin = $state<{ lat: number; lng: number } | null>(null);
  let sidebarHasMore = $state(false);
  let sidebarTotalCount = $state<number | null>(null);
  let sidebarApproximateTotal = $state(false);
  let sidebarPageLoading = $state(false);
  let originFallbackRequested = false;
  let originFallbackResolved = $state(false);
  let lazyMarkersPromise: Promise<GlobeMarkersResponse> | null = null;
  let globeDataRequestId = 0;
  let globeDataRefreshToken = $state(0);
  let markerFilterRequestId = 0;
  let highlightedMarkerIds = $state<Set<number> | null>(null);

  const toShopEntries = (detailShops: GlobeShop[]): ShopEntry[] =>
    detailShops.map((shop) => ({
      id: shop.id,
      name: shop.name,
      location: {
        latitude: shop.location.coordinates[1],
        longitude: shop.location.coordinates[0]
      },
      density: shop.density
    }));

  const loadSidebarDetails = async (append = false) => {
    const origin = sidebarOrigin;
    if (append && (!sidebarHasMore || sidebarPageLoading)) return;

    const requestId = ++sidebarDetailsRequestId;
    const offset = append ? (shops?.length ?? 0) : 0;
    if (!append) {
      allDetailsLoaded = false;
      sidebarHasMore = false;
      sidebarTotalCount = null;
      sidebarApproximateTotal = false;
    }
    sidebarPageLoading = true;

    try {
      const data = await orpc.globe.shops({
        ...(origin ? { lat: origin.lat, lng: origin.lng } : {}),
        offset,
        ...(hasStructuredFilter
          ? { f: serializeShopFilterState($state.snapshot(filterState)) }
          : {})
      });
      if (requestId !== sidebarDetailsRequestId) return;

      // `globe.shops` answers with the paged shape unless it was given `ids`,
      // and this call never sends `ids` — so in practice the paged branch is
      // the only one that can arrive here. The union is part of the published
      // contract, so it is still narrowed rather than cast, and the fallbacks
      // below only cover the branch this request cannot produce.
      const page = 'hasMore' in data ? data : null;
      for (const shop of data.shops) {
        shopDetailsCache.set(shop.id, shop);
      }
      const entries = toShopEntries(data.shops);
      shops = append ? [...(shops ?? []), ...entries] : entries;
      sidebarHasMore = page?.hasMore ?? false;
      sidebarTotalCount = page?.totalCount ?? data.shops.length;
      sidebarApproximateTotal = page?.approximateTotal ?? false;
    } catch (e) {
      if (requestId !== sidebarDetailsRequestId) return;
      console.error('Failed to load sidebar shop details:', e);
      if (!append) shops = [];
    } finally {
      if (requestId === sidebarDetailsRequestId) {
        allDetailsLoaded = true;
        sidebarPageLoading = false;
      }
    }
  };

  const fetchMarkers = () => {
    if (!lazyMarkersPromise) {
      lazyMarkersPromise = orpc.globe.markers({}).catch((error) => {
        lazyMarkersPromise = null;
        throw error;
      });
    }
    return lazyMarkersPromise;
  };

  const fetchFilteredMarkerIds = async (filter: ShopFilterState) => {
    const data = await orpc.globe.markers({
      ...(countActiveFilters(filter) > 0
        ? { f: serializeShopFilterState($state.snapshot(filter)) }
        : {})
    });
    return new Set(data.shops.map((shop) => shop.id));
  };

  const fetchShopDetail = async (id: number): Promise<GlobeShop | null> => {
    const cached = shopDetailsCache.get(id);
    if (cached) return cached;
    try {
      const data = await orpc.globe.shops({ ids: String(id) });
      if (data.shops.length > 0) {
        shopDetailsCache.set(id, data.shops[0]);
        return data.shops[0];
      }
    } catch (e) {
      console.error(`Failed to fetch detail for shop ${id}:`, e);
    }
    return null;
  };

  // ---- Pinned / hover shop state ----
  let markerHoveredShop = $state<GlobeShop | null>(null);
  let pinnedShop = $state<GlobeShop | null>(null);
  let hoveredMarkerId = $state<number | null>(null);
  let pinnedMarkerId = $state<number | null>(null);

  let cursorPos = $state({ x: 0, y: 0 });
  let isCompactViewport = $derived(!viewport.md);
  let isCoarsePointer = $state(false);

  // ---- Sidebar state ----
  let sidebarOpen = $state(false);
  let sidebarCollapsed = $state(false);
  let sidebarExpandedWidth = $state<number | undefined>(undefined);
  // ---- Floating sidebar position/size (desktop) ----
  let sidebarPos = $state({ x: 16, y: 64 });
  let sidebarSize = $state<{ w: number | undefined; h: number | undefined }>({
    w: undefined,
    h: undefined
  });
  let isDraggingSidebar = $state(false);
  let isResizingSidebar = $state(false);
  let sidebarDragStart = { mx: 0, my: 0, sx: 0, sy: 0 };
  let sidebarResizeStart = { mx: 0, my: 0, sw: 0, sh: 0 };
  let searchQuery = $state('');
  // Structured shop filter (URL `f` param) — translated server-side by the
  // shared engine; the sidebar text search stays a client-side quick filter.
  // Region selection lives here too, as a `regions` slot: the globe has no
  // separate notion of "the current region", so clicking a shop and picking a
  // region in the panel go through the same state and the same server pass.
  //
  // Seeding from the prop is a one-off: a drill link that arrives while the
  // globe is already mounted (it stays alive across `/` ↔ `/globe`) is adopted
  // by the effect below, once the map is ready.
  let filterState = $state<ShopFilterState>(untrack(() => initialFilter) ?? emptyShopFilterState());
  let filterPanelOpen = $state(false);
  const hasStructuredFilter = $derived(countActiveFilters(filterState) > 0);
  /**
   * Localized names (`labels`) and ancestor chains (`chains`) for every region
   * currently in the filter, keyed by region ID. Seeded by the server for the
   * URL's selection and extended in-session by the two client-side paths that
   * can add regions — a clicked shop (its detail carries the whole localized
   * chain) and the filter panel's apply (the cascade carries it) — so nothing
   * ever renders as a raw ID until the next full load re-resolves the index.
   */
  let regionIndex = $state<RegionLabelIndex>(
    untrack(() => initialRegionIndex) ?? EMPTY_REGION_LABEL_INDEX
  );
  /** What the filter panel labels its region chips with. */
  const regionLabels = $derived(regionIndex.labels);
  const cardRefs = new SvelteMap<string, HTMLDivElement | undefined>();

  const syncResponsiveFlags = () => {
    isCoarsePointer = isTouchscreen();
    if (isCompactViewport) {
      isDraggingSidebar = false;
      isResizingSidebar = false;
      sidebarCollapsed = false;
    }
  };

  const getSidebarCssVars = () =>
    [
      `--globe-sidebar-left: ${sidebarPos.x}px`,
      `--globe-sidebar-top: ${sidebarPos.y}px`,
      sidebarSize.w !== undefined ? `--globe-sidebar-width: ${sidebarSize.w}px` : '',
      sidebarSize.h !== undefined ? `--globe-sidebar-height: ${sidebarSize.h}px` : ''
    ]
      .filter(Boolean)
      .join('; ');

  let listSentinelEl = $state<HTMLDivElement | undefined>();
  let sidebarReady = $state(false);

  $effect(() => {
    const sentinel = listSentinelEl;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) void loadSidebarDetails(true);
      },
      { threshold: 0 }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  });

  // ---- Region selection ----
  // Derived, never stored: the globe's sidebar header describes the region the
  // filter is drilled into, which is the first `regions` entry. A filter with
  // no region (or with several added through the panel) reads as the world view,
  // which is exactly what it filters.
  const regionChain = $derived(
    (filterState.regions?.[0] ? regionIndex.chains[filterState.regions[0]] : undefined) ?? []
  );
  const regionTitle = $derived(regionChain[regionChain.length - 1]?.name ?? m.world());
  /** Ancestors of the selected region, root-first — drilling up re-selects one. */
  const regionHierarchy = $derived(
    regionChain.slice(0, -1).map((entry) => ({ id: entry.id, label: entry.name }))
  );

  const filteredShops = $derived.by(() => {
    const sourceShops = shops;
    if (!sourceShops) return null;
    const q = searchQuery.trim().toLowerCase();
    // Everything in `filterState` — region, hours, activity, games — is applied
    // by the server query the sidebar page was fetched with, so the list only
    // narrows the loaded page further by free text.
    if (!q) return sourceShops;
    return sourceShops.filter((entry) => {
      const shop = shopDetailsCache.get(entry.id);
      if (!shop) return false;
      return (
        shop.name.toLowerCase().includes(q) ||
        shop.address.region?.some((entry) => entry.name.toLowerCase().includes(q)) === true ||
        shop.address.general.some((value) => value.toLowerCase().includes(q))
      );
    });
  });

  $effect(() => {
    const key = hoveredMarkerId != null ? `${hoveredMarkerId}` : '';
    const instance = map;
    if (!instance?.getLayer(SHOPS_ACTIVE_LAYER_ID)) return;
    instance.setFilter(SHOPS_ACTIVE_LAYER_ID, ['==', ['get', 'key'], key]);
  });

  $effect(() => {
    const key = pinnedMarkerId != null ? `${pinnedMarkerId}` : '';
    const instance = map;
    if (!instance?.getLayer(SHOPS_PINNED_LAYER_ID)) return;
    instance.setFilter(SHOPS_PINNED_LAYER_ID, ['==', ['get', 'key'], key]);
  });

  // The sidebar contains only one page of shop details. Query the marker endpoint
  // separately so the globe highlights every shop matching the active filters.
  $effect(() => {
    const filter = filterState;
    const requestId = ++markerFilterRequestId;

    if (countActiveFilters(filter) === 0) {
      highlightedMarkerIds = null;
      return;
    }

    void fetchFilteredMarkerIds(filter)
      .then((ids) => {
        if (requestId === markerFilterRequestId) highlightedMarkerIds = ids;
      })
      .catch((error) => {
        if (requestId !== markerFilterRequestId) return;
        console.error('Failed to load filtered globe markers:', error);
        highlightedMarkerIds = null;
      });
  });

  $effect(() => {
    const refreshToken = globeDataRefreshToken;
    const requestId = ++globeDataRequestId;
    void refreshToken;

    void (async () => {
      try {
        const response = await fetchMarkers();
        if (requestId !== globeDataRequestId) return;
        const markerEntries: ShopEntry[] = response.shops.map((s) => ({
          id: s.id,
          name: s.name,
          location: { latitude: s.lat, longitude: s.lng },
          density: s.density
        }));
        markers = markerEntries;
        markerLookup.clear();
        for (const entry of markerEntries) markerLookup.set(`${entry.id}`, entry);
        // Details are loaded lazily when the sidebar opens — not eagerly here.
        // Update cached details' density from fresh markers so sidebar sorting
        // (by distance) still works without re-fetching everything.
        for (const m of markerEntries) {
          const cached = untrack(() => shopDetailsCache.get(m.id));
          if (cached) cached.density = m.density;
        }
      } catch (error) {
        if (requestId !== globeDataRequestId) return;
        console.error('Failed to load globe markers:', error);
      }
    })();
  });

  /**
   * An origin in the map surface's datum.
   *
   * The origin is the anchor the shops are ordered by distance from, and the
   * shops are stored in that space (GCJ02 on the mainland). Both sources below
   * are WGS84 — a device fix and the IP-derived city centre — so they have to
   * move into the surface's space before they are used as an anchor; a WGS84
   * point compared against GCJ02 shops sits ~500 m off.
   */
  const toSurfaceOrigin = async (origin: { latitude: number; longitude: number }) => {
    const converted = await convertCoordinates({
      latitude: origin.latitude,
      longitude: origin.longitude
    });
    return { lat: converted.latitude, lng: converted.longitude };
  };

  // All sidebar requests use one origin. Start from the last cached device
  // location, then replace it only when the user picks a map point or shop.
  $effect(() => {
    if (sidebarOrigin) return;
    const cached = getCachedLocation(false);
    if (cached) {
      void toSurfaceOrigin(cached).then((anchor) => {
        if (!sidebarOrigin) sidebarOrigin = anchor;
        originFallbackResolved = true;
      });
      return;
    }
    if (originFallbackRequested) return;
    originFallbackRequested = true;

    void getIpOrigin()
      .then((origin) => (origin ? toSurfaceOrigin(origin) : null))
      .then((anchor) => {
        if (anchor && !sidebarOrigin) sidebarOrigin = anchor;
        originFallbackResolved = true;
      });
  });

  // Region is no longer a server-side filter of its own: it is part of
  // `filterState`, so changing the filter, the origin, or nothing at all all
  // restart the same paginated query.
  $effect(() => {
    const origin = sidebarOrigin;
    const fallbackResolved = originFallbackResolved;
    const filter = filterState;
    void filter;
    if (!origin && !fallbackResolved) return;
    void loadSidebarDetails();
  });

  $effect(() => {
    const instance = map;
    const markersData = markers;
    const highlightedIds = highlightedMarkerIds;
    if (!instance || !markersData) return;
    const source = instance.getSource(SHOPS_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
    if (!source) return;
    source.setData({
      type: 'FeatureCollection',
      features: markersData.map((entry) => ({
        type: 'Feature' as const,
        geometry: {
          type: 'Point' as const,
          coordinates: [entry.location.longitude, entry.location.latitude]
        },
        properties: {
          key: `${entry.id}`,
          density: entry.density,
          isFilteredOut: highlightedIds?.has(entry.id) ? 0 : highlightedIds ? 1 : 0,
          name: entry.name.replace('（', '(').replace('）', ')')
        }
      }))
    });
  });

  let adoptedInitialState = false;

  // The globe stays mounted across `/` ↔ `/globe`, so a drill link can arrive
  // long after mount. Adopt the server-resolved state (filter plus localized
  // region names) when one does; interactive changes flow the other way, from
  // state to URL, so this runs at most once per arrival.
  $effect(() => {
    if (adoptedInitialState) return;
    const filter = initialFilter;
    const resolvedRegionIndex = initialRegionIndex;
    const instance = map;
    const markersData = markers;
    if (!instance || !markersData) return;

    const urlParams = page.url.searchParams;
    const lat = urlParams.get('lat');
    const lng = urlParams.get('lng');
    const zoom = urlParams.get('zoom');
    if (!lat || !lng || !zoom) return;

    adoptedInitialState = true;
    if (filter) {
      filterState = filter;
      regionIndex = resolvedRegionIndex ?? EMPTY_REGION_LABEL_INDEX;
    }

    sidebarOrigin = { lat: parseFloat(lat), lng: parseFloat(lng) };
    sidebarOpen = true;

    flyToWithAnticipatedBasemap(instance, {
      center: [parseFloat(lng), parseFloat(lat)],
      zoom: parseFloat(zoom),
      duration: 2000
    });
  });

  /**
   * Warm the browser cache with the basemap tiles around a camera target so
   * the flyTo arrives on an already-drawn map. Reads the style's tile URL
   * templates generically — any XYZ source the style declares.
   */
  const prefetchStyleTiles = (instance: maplibregl.Map, center: [number, number], zoom: number) => {
    if (!instance.isStyleLoaded()) return;
    const style = instance.getStyle();
    const z = Math.floor(zoom);
    const scale = 1 << z;
    const cx = Math.floor(((center[0] + 180) / 360) * scale);
    const cy = Math.floor(
      ((1 -
        Math.log(
          Math.tan((center[1] * Math.PI) / 180) + 1 / Math.cos((center[1] * Math.PI) / 180)
        ) /
          Math.PI) /
        2) *
        scale
    );
    for (const source of Object.values(style.sources)) {
      const tiles = (source as { tiles?: string[] }).tiles;
      if (!tiles?.length) continue;
      const template = tiles[0]!;
      if (!template.includes('{z}')) continue;
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const x = (((cx + dx) % scale) + scale) % scale;
          const y = Math.max(0, Math.min(scale - 1, cy + dy));
          const url = template
            .replaceAll('{z}', String(z))
            .replaceAll('{x}', String(x))
            .replaceAll('{y}', String(y));
          // Fire-and-forget: warm the browser cache before the camera arrives.
          void fetch(url, { method: 'GET', priority: 'low' } as RequestInit).catch(() => undefined);
        }
      }
    }
  };

  const flyToWithAnticipatedBasemap = (
    instance: maplibregl.Map,
    options: maplibregl.FlyToOptions & { center: maplibregl.LngLatLike; zoom: number }
  ) => {
    const center = maplibregl.LngLat.convert(options.center);
    prefetchStyleTiles(instance, [center.lng, center.lat], options.zoom);
    instance.flyTo(options);
  };

  const flyToShop = (entry: ShopEntry) => {
    const instance = map;
    if (!instance) return;
    flyToWithAnticipatedBasemap(instance, {
      center: [entry.location.longitude, entry.location.latitude],
      zoom: Math.max(instance.getZoom(), 10),
      duration: 1200
    });
  };

  const pinShop = (shopEntry: ShopEntry) => {
    sidebarOrigin = {
      lat: shopEntry.location.latitude,
      lng: shopEntry.location.longitude
    };
    pinnedMarkerId = shopEntry.id;
    hoveredMarkerId = null;
    markerHoveredShop = null;
    // Set pinnedShop from cache or fetch on demand
    const cached = shopDetailsCache.get(shopEntry.id);
    if (cached) {
      pinnedShop = cached;
      applyShopRegion(cached);
    } else {
      pinnedShop = null;
      void fetchShopDetail(shopEntry.id).then((detail) => {
        if (detail && pinnedMarkerId === shopEntry.id) {
          pinnedShop = detail;
          applyShopRegion(detail);
        }
      });
    }
    flyToShop(shopEntry);
    if (isCompactViewport) sidebarOpen = true;
    requestAnimationFrame(() => {
      cardRefs.get(`${shopEntry.id}`)?.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest'
      });
    });
  };

  const enterShopLocationPickMode = () => {
    const user = page.data.session?.user;
    if (!user) {
      window.dispatchEvent(new CustomEvent('nearcade-login'));
      return;
    }
    if (!(hasBoundPhone(user) || user.userType === 'site_admin')) {
      phoneRequiredToast();
      return;
    }
    shopLocationPickMode = true;
    pendingShopCoords = null;
    // Reset cursor
    map?.getCanvas().setAttribute('style', 'cursor: crosshair');
  };

  const exitShopLocationPickMode = () => {
    shopLocationPickMode = false;
    pendingShopCoords = null;
    shopPickMarker?.remove();
    shopPickMarker = null;
    map?.getCanvas().removeAttribute('style');
  };

  const confirmShopLocation = () => {
    if (!pendingShopCoords) return;
    const { lat, lng } = pendingShopCoords;
    const params = new URLSearchParams({
      lat: lat.toFixed(6),
      lng: lng.toFixed(6)
    });
    exitShopLocationPickMode();
    void goto(`${base}/shops/new?${params}`);
  };

  // Apply the structured filter: update state, then mirror it into the `f`
  // URL param via replaceState so filtered views stay shareable without a
  // navigation (the globe page is fully client-side).
  //
  // `regionChains` is the panel's in-session contribution: regions picked in
  // the cascade arrive with their localized chains, which are merged into the
  // index here — the same shortcut as applyShopRegion — so the sidebar
  // breadcrumb and the panel's chips resolve them instead of degrading to raw
  // IDs until the next full load re-resolves the index server-side.
  const applyGlobeFilter = (
    state: ShopFilterState,
    regionChains: Record<string, AddressRegionEntry[]> = {}
  ) => {
    const chains = Object.values(regionChains);
    if (chains.length > 0) {
      regionIndex = mergeRegionLabelIndexes(
        regionIndex,
        ...chains.map((chain) => regionLabelIndexFromChain(chain, currentLocale))
      );
    }
    filterState = state;
    filterPanelOpen = false;
    const params = new SvelteURLSearchParams(page.url.searchParams);
    if (countActiveFilters(state) > 0) {
      params.set('f', serializeShopFilterState(state));
    } else {
      params.delete('f');
    }
    // `f` is now the whole filter, so the pre-filter `region` parameter is
    // dropped: left in place it would be folded back in on the next load and
    // resurrect a region the user has since drilled out of.
    params.delete('region');
    const qs = params.toString();
    history.replaceState(
      history.state,
      '',
      `${page.url.pathname}${qs ? `?${qs}` : ''}${page.url.hash}`
    );
  };

  /** Replace the region selection, leaving every other filter dimension alone. */
  const setGlobeRegions = (regions: string[]) => {
    if (regions.length === 0) {
      if (!filterState.regions) return;
      const withoutRegions = { ...filterState };
      delete withoutRegions.regions;
      applyGlobeFilter(withoutRegions);
      return;
    }
    applyGlobeFilter({ ...filterState, regions });
  };

  /**
   * Selecting a shop fills the region filter with the region it sits in — the
   * same slot the cascade in the filter panel fills, so the two can never
   * disagree and every other active filter keeps applying alongside it.
   *
   * The shop detail already carries its whole localized region chain, so the
   * names for the sidebar title, the drill-up breadcrumb and the panel's chip
   * are indexed from it directly instead of costing another round trip. A shop
   * with no region (legacy rows) simply leaves the region filter as it is: it
   * has no ID to select, and matching on names would be a filter the server
   * cannot reproduce.
   */
  const applyShopRegion = (shop: GlobeShop) => {
    const chain = shop.address.region;
    const leafId = chain?.[chain.length - 1]?.id;
    if (!leafId) return;
    regionIndex = mergeRegionLabelIndexes(
      regionIndex,
      regionLabelIndexFromChain(chain, currentLocale)
    );
    setGlobeRegions([leafId]);
  };

  const isShopInCurrentFilter = (shopId: number): boolean => {
    const fs = filteredShops;
    if (!fs) return false;
    return fs.some((entry) => entry.id === shopId);
  };

  // ---- Floating sidebar drag / resize (desktop) ----
  const clampSidebarPos = (x: number, y: number) => ({
    x: Math.max(0, Math.min(window.innerWidth - (sidebarCollapsed ? 52 : sidebarSize.w!), x)),
    y: Math.max(0, Math.min(window.innerHeight - 60, y))
  });

  const startSidebarDrag = (e: PointerEvent) => {
    if (isCompactViewport || sidebarCollapsed) return;
    if ((e.target as HTMLElement).closest('button')) return;
    isDraggingSidebar = true;
    sidebarDragStart = { mx: e.clientX, my: e.clientY, sx: sidebarPos.x, sy: sidebarPos.y };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    e.preventDefault();
  };

  const moveSidebarDrag = (e: PointerEvent) => {
    if (!isDraggingSidebar) return;
    const nx = sidebarDragStart.sx + e.clientX - sidebarDragStart.mx;
    const ny = sidebarDragStart.sy + e.clientY - sidebarDragStart.my;
    sidebarPos = clampSidebarPos(nx, ny);
  };

  const stopSidebarDrag = () => {
    isDraggingSidebar = false;
  };

  const startSidebarResize = (e: PointerEvent) => {
    if (isCompactViewport) return;
    isResizingSidebar = true;
    sidebarResizeStart = { mx: e.clientX, my: e.clientY, sw: sidebarSize.w!, sh: sidebarSize.h! };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    e.preventDefault();
  };

  const moveSidebarResize = (e: PointerEvent) => {
    if (!isResizingSidebar) return;
    const nw = Math.max(280, sidebarResizeStart.sw + e.clientX - sidebarResizeStart.mx);
    const nh = Math.max(300, sidebarResizeStart.sh + e.clientY - sidebarResizeStart.my);
    sidebarSize = {
      w: Math.min(window.innerWidth - sidebarPos.x, nw),
      h: Math.min(window.innerHeight - sidebarPos.y, nh)
    };
  };

  const stopSidebarResize = () => {
    isResizingSidebar = false;
  };

  const collapseSidebar = () => {
    if (isCompactViewport) return;
    sidebarExpandedWidth = sidebarSize.w;
    sidebarCollapsed = true;
  };

  const expandSidebar = () => {
    if (isCompactViewport) return;
    if (sidebarExpandedWidth !== undefined) {
      sidebarSize.w = sidebarExpandedWidth;
    }
    sidebarCollapsed = false;
  };

  // ---- Sun position ----
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const toDeg = (rad: number) => (rad * 180) / Math.PI;

  const getSunPosition = (date: Date) => {
    const MS_PER_DAY = 1e3 * 60 * 60 * 24;
    const J1970 = 2440588;
    const J2000 = 2451545;
    const e = toRad(23.4397);
    const days = date.valueOf() / MS_PER_DAY - 0.5 + J1970 - J2000;
    const M = toRad(357.5291 + 0.98560028 * days);
    const C = 1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 3e-4 * Math.sin(3 * M);
    const L = M + toRad(C + 102.9372) + Math.PI;
    const dec = Math.asin(Math.sin(L) * Math.sin(e));
    const ra = Math.atan2(Math.sin(L) * Math.cos(e), Math.cos(L));
    const th0 = toRad(280.16 + 360.9856235 * days);
    const lng = ra - th0;
    const x = Math.cos(dec) * Math.sin(lng);
    const y = -Math.sin(dec);
    const z = -Math.cos(dec) * Math.cos(lng);
    const polar = Math.acos(z);
    const azimuth = Math.atan2(x, y);
    return { azimuthDeg: (toDeg(azimuth) + 360) % 360, polarDeg: toDeg(polar) };
  };

  const atmosphereBlend: maplibregl.SkySpecification['atmosphere-blend'] = [
    'interpolate',
    ['linear'],
    ['zoom'],
    // Full built-in atmosphere while zoomed out on the globe.
    0,
    0.4,
    // Keep it strong through the mid-zoom range so the custom atmosphere shell
    // enhances rather than replaces the built-in sky contribution.
    8,
    0.4,
    // Fade it back as the camera zooms in toward flat-map detail.
    10,
    0.1
  ];
  let deferredVisualsRafId: number | null = null;
  let deferredVisualsRafTailId: number | null = null;
  let deferredVisualsRetryTimeoutId: number | null = null;
  const sunPosition = $derived.by(() => {
    const { azimuthDeg, polarDeg } = getSunPosition(viewTime);
    return { azimuth: azimuthDeg, polar: polarDeg };
  });

  const a = $derived(sunPosition.azimuth);
  const p = $derived(sunPosition.polar);

  const isShopMarkersEnabled = () => globeFeatureSettings.mapOverlays.shopMarkers;

  const getAtmosphereBlend = (): maplibregl.SkySpecification['atmosphere-blend'] =>
    globeFeatureSettings.visualLayers.atmosphere ? atmosphereBlend : 0;

  const syncScene = (instance: maplibregl.Map, azimuth = a, polar = p) => {
    instance.setProjection({ type: 'globe' });
    instance.setLight({
      anchor: 'map',
      intensity: 0.12,
      position: [1, azimuth, polar]
    });
    instance.setSky({ 'atmosphere-blend': getAtmosphereBlend() });
  };

  const toDatetimeLocalValue = (d: Date) => {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  const setLayerVisibility = (instance: maplibregl.Map, layerId: string, visible: boolean) => {
    if (instance.getLayer(layerId)) {
      const desired = visible ? 'visible' : 'none';
      // Skip the API call if the layer is already in the desired state —
      // each setLayoutProperty call can trigger style recalculation.
      if (instance.getLayoutProperty(layerId, 'visibility') !== desired) {
        instance.setLayoutProperty(layerId, 'visibility', desired);
      }
    }
  };

  const cancelDeferredVisualsLayer = () => {
    if (deferredVisualsRafId !== null) window.cancelAnimationFrame(deferredVisualsRafId);
    if (deferredVisualsRafTailId !== null) window.cancelAnimationFrame(deferredVisualsRafTailId);
    if (deferredVisualsRetryTimeoutId !== null) window.clearTimeout(deferredVisualsRetryTimeoutId);
    deferredVisualsRafId = null;
    deferredVisualsRafTailId = null;
    deferredVisualsRetryTimeoutId = null;
  };

  const scheduleDeferredVisualsLayer = (instance: maplibregl.Map) => {
    if (instance.getLayer('globe-visuals')) return;
    if (
      deferredVisualsRafId !== null ||
      deferredVisualsRafTailId !== null ||
      deferredVisualsRetryTimeoutId !== null
    ) {
      return;
    }

    deferredVisualsRafId = window.requestAnimationFrame(() => {
      deferredVisualsRafId = null;
      deferredVisualsRafTailId = window.requestAnimationFrame(() => {
        deferredVisualsRafTailId = null;
        if (!map || map.getCanvas() !== instance.getCanvas() || !instance.isStyleLoaded()) {
          // Style can still report not-loaded right after style.load while
          // MapLibre continues internal setup. Retry shortly instead of giving up.
          if (map && map.getCanvas() === instance.getCanvas() && !instance.isStyleLoaded()) {
            deferredVisualsRetryTimeoutId = window.setTimeout(() => {
              deferredVisualsRetryTimeoutId = null;
              scheduleDeferredVisualsLayer(instance);
            }, 180);
          }
          return;
        }
        // If the camera is still flying/zooming, postpone the heavy visuals-layer
        // attach (shader compile + texture upload) until the transition settles.
        if (instance.isMoving() || instance.isZooming()) {
          scheduleDeferredVisualsLayer(instance);
          return;
        }
        if (!instance.getLayer('globe-visuals')) {
          ensureVisualsLayer(instance);
        }
      });
    });
  };

  const applyVisualsDevSettings = (layer: GlobeVisualsLayer) => {
    const visualLayers = globeFeatureSettings.visualLayers;
    layer.setSun(a, p);
    layer.setMeshVisible('specular', visualLayers.specular);
    layer.setMeshVisible('nightLights', visualLayers.nightLights);
    layer.setMeshVisible('atmosphere', visualLayers.atmosphere);
    layer.setMeshVisible('clouds', visualLayers.clouds);
    layer.setMeshVisible('cloudShadow', visualLayers.cloudShadows);
    layer.setMeshVisible('dayMap', visualLayers.dayMap);
    layer.setCloudShadowOpacity(visualLayers.cloudShadowOpacity);
  };

  const syncVisualTextureDetail = (instance: maplibregl.Map, settle = false) => {
    const zoom = instance.getZoom();
    const highRes = mode === 'fullscreen';
    visualsLayer?.setTextureDetail(zoom, highRes, !settle);
    dayMapLayer?.setTextureDetail(zoom, highRes, !settle);
  };

  const getEnabledVisualLayerNames = (): GlobeLayerName[] => {
    const visualLayers = globeFeatureSettings.visualLayers;
    const layerNames: GlobeLayerName[] = [];
    if (visualLayers.specular) layerNames.push('specular');
    if (visualLayers.nightLights) layerNames.push('nightLights');
    if (visualLayers.atmosphere) layerNames.push('atmosphere');
    if (visualLayers.clouds) layerNames.push('clouds');
    if (visualLayers.cloudShadows) layerNames.push('cloudShadow');
    if (visualLayers.dayMap) layerNames.push('dayMap');
    return layerNames;
  };

  const getStyleOverlayAnchor = (instance: maplibregl.Map) => {
    const layers = instance.getStyle().layers;
    const lastFillIndex = layers.reduce(
      (lastIndex, layer, index) => (layer.type === 'fill' ? index : lastIndex),
      -1
    );
    const overlayLayers = layers.slice(lastFillIndex + 1);

    // The globe style variant keeps only the label raster overlays after the
    // fill layers, so the first raster layer is a stable place to put the
    // globe textures above every basemap fill while keeping labels on top.
    return (
      overlayLayers.find((layer) => layer.type === 'raster')?.id ??
      overlayLayers.find((layer) => layer.type === 'symbol')?.id
    );
  };

  const getBoundaryLayers = (instance: maplibregl.Map) =>
    instance
      .getStyle()
      .layers.filter(
        (layer) =>
          layer.type === 'line' &&
          'source-layer' in layer &&
          typeof layer['source-layer'] === 'string' &&
          ['country_region', 'tcountry_region', 'admin_division1'].includes(layer['source-layer'])
      );

  const syncGlobeTextureLayerOrder = (instance: maplibregl.Map) => {
    // MapLibre omits custom layers from getStyle().layers, so their positions
    // cannot be checked there. Reorder them directly after setStyle; then put
    // administrative boundaries back above the textures and below basemap
    // labels.
    const beforeId = getStyleOverlayAnchor(instance);
    if (!beforeId) return;

    for (const layerId of ['globe-daymap', 'globe-visuals']) {
      if (!instance.getLayer(layerId)) continue;
      instance.moveLayer(layerId, beforeId);
    }

    for (const layer of getBoundaryLayers(instance)) {
      instance.moveLayer(layer.id, beforeId);
    }
  };

  const ensureVisualsLayer = (instance: maplibregl.Map, forceRebuild = false) => {
    if (forceRebuild) {
      if (instance.getLayer('globe-visuals')) {
        instance.removeLayer('globe-visuals');
        visualsLayer = null;
      }
      if (instance.getLayer('globe-daymap')) {
        instance.removeLayer('globe-daymap');
        dayMapLayer = null;
      }
    }

    const enabledLayerNames = getEnabledVisualLayerNames();
    const dayMapEnabled = enabledLayerNames.includes('dayMap');
    const enhancementNames = enabledLayerNames.filter((n) => n !== 'dayMap');
    let didAddTextureLayer = false;

    // Place custom surfaces above the basemap's land and ocean fills, but
    // below its administrative boundaries and labels. The style emits water
    // fills after some unrelated vector lines, so a generic first-line anchor
    // would leave the low-zoom ocean covering the day map.
    const textureOverlayAnchor = getStyleOverlayAnchor(instance);

    if (dayMapEnabled && !instance.getLayer('globe-daymap')) {
      dayMapLayer = new GlobeVisualsLayer(VISUAL_TEXTURE_URLS.low, {
        id: 'globe-daymap',
        enabledLayers: ['dayMap'],
        highResolutionTextureSet: VISUAL_TEXTURE_URLS.high,
        highResolutionPrefetchZoom: VISUAL_TEXTURE_HIGH_RES_PREFETCH_ZOOM,
        highResolutionSwapZoom: VISUAL_TEXTURE_HIGH_RES_SWAP_ZOOM,
        highResolutionReleaseZoom: VISUAL_TEXTURE_HIGH_RES_RELEASE_ZOOM,
        ktx2TranscoderPath: VISUAL_TEXTURE_TRANSCODER_PATH
      });
      dayMapLayer.setSun(a, p);
      dayMapLayer.setMeshVisible('dayMap', true);
      dayMapLayer.setTextureDetail(instance.getZoom(), mode === 'fullscreen');
      instance.addLayer(dayMapLayer, textureOverlayAnchor);
      didAddTextureLayer = true;
    } else if (!dayMapEnabled && instance.getLayer('globe-daymap')) {
      instance.removeLayer('globe-daymap');
      dayMapLayer = null;
    }

    // Keep the remaining visual enhancements in the same layer band as the
    // day map, beneath the basemap's boundaries and labels.
    if (enhancementNames.length === 0) {
      if (instance.getLayer('globe-visuals')) {
        instance.removeLayer('globe-visuals');
        visualsLayer = null;
      }
      if (didAddTextureLayer) syncGlobeTextureLayerOrder(instance);
      return;
    }

    if (!instance.getLayer('globe-visuals')) {
      visualsLayer = new GlobeVisualsLayer(VISUAL_TEXTURE_URLS.low, {
        enabledLayers: enhancementNames,
        highResolutionTextureSet: VISUAL_TEXTURE_URLS.high,
        highResolutionPrefetchZoom: VISUAL_TEXTURE_HIGH_RES_PREFETCH_ZOOM,
        highResolutionSwapZoom: VISUAL_TEXTURE_HIGH_RES_SWAP_ZOOM,
        highResolutionReleaseZoom: VISUAL_TEXTURE_HIGH_RES_RELEASE_ZOOM,
        ktx2TranscoderPath: VISUAL_TEXTURE_TRANSCODER_PATH
      });
      applyVisualsDevSettings(visualsLayer);
      syncVisualTextureDetail(instance);
      instance.addLayer(visualsLayer, textureOverlayAnchor);
      didAddTextureLayer = true;
    } else if (visualsLayer) {
      applyVisualsDevSettings(visualsLayer);
      syncVisualTextureDetail(instance);
    }

    if (didAddTextureLayer) syncGlobeTextureLayerOrder(instance);
  };

  const applyFeatureVisibility = (instance: maplibregl.Map) => {
    if (isShopMarkersEnabled()) {
      for (const id of [SHOPS_LAYER_ID, SHOPS_ACTIVE_LAYER_ID, SHOPS_PINNED_LAYER_ID]) {
        setLayerVisibility(instance, id, true);
      }
      setLayerVisibility(
        instance,
        SHOPS_NAME_LAYER_ID,
        mode === 'fullscreen' && labelLayersEnabled
      );
    }
  };

  const applyModeLayers = (instance: maplibregl.Map, currentMode: 'landing' | 'fullscreen') => {
    const allLayers = [SHOPS_NAME_LAYER_ID];
    if (currentMode === 'landing') {
      for (const layerId of allLayers) setLayerVisibility(instance, layerId, false);
      applyFeatureVisibility(instance);
    } else {
      applyFeatureVisibility(instance);
    }
  };

  const ensureMapLayers = (instance: maplibregl.Map, options: EnsureMapLayersOptions = {}) => {
    if (isShopMarkersEnabled() && !instance.getSource(SHOPS_SOURCE_ID)) {
      instance.addSource(SHOPS_SOURCE_ID, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
      });
    }

    // Globe visual enhancements (clouds + night lights + specular + atmosphere).
    // The day map layer is created immediately; the enhancement layer may be deferred.
    ensureVisualsLayer(instance);
    if (options.deferVisuals && !instance.getLayer('globe-visuals')) {
      scheduleDeferredVisualsLayer(instance);
    }

    if (isShopMarkersEnabled() && !instance.getLayer(SHOPS_LAYER_ID)) {
      instance.addLayer({
        id: SHOPS_LAYER_ID,
        type: 'circle',
        source: SHOPS_SOURCE_ID,
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 1, 3, 6, 5, 10, 7, 14, 10],
          'circle-color': DENSITY_COLOR_EXPR,
          'circle-stroke-width': 1.5,
          'circle-stroke-color': 'rgba(255,255,255,0.6)',
          'circle-opacity': ['case', ['==', ['get', 'isFilteredOut'], 1], 0.18, 0.9],
          'circle-stroke-opacity': ['case', ['==', ['get', 'isFilteredOut'], 1], 0.12, 0.6]
        }
      });
    }

    if (isShopMarkersEnabled() && !instance.getLayer(SHOPS_ACTIVE_LAYER_ID)) {
      instance.addLayer({
        id: SHOPS_ACTIVE_LAYER_ID,
        type: 'circle',
        source: SHOPS_SOURCE_ID,
        filter: ['==', ['get', 'key'], ''],
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 1, 5, 6, 8, 10, 11, 14, 15],
          'circle-color': DENSITY_COLOR_EXPR,
          'circle-stroke-width': 2,
          'circle-stroke-color': 'rgba(255,255,255,0.75)',
          'circle-opacity': 1
        }
      });
    }

    if (isShopMarkersEnabled() && !instance.getLayer(SHOPS_PINNED_LAYER_ID)) {
      instance.addLayer({
        id: SHOPS_PINNED_LAYER_ID,
        type: 'circle',
        source: SHOPS_SOURCE_ID,
        filter: ['==', ['get', 'key'], ''],
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 1, 7, 6, 11, 10, 14, 14, 18],
          'circle-color': DENSITY_COLOR_EXPR,
          'circle-stroke-width': 3,
          'circle-stroke-color': '#fbbf24',
          'circle-opacity': 1
        }
      });
    }

    if (isShopMarkersEnabled() && !instance.getLayer(SHOPS_NAME_LAYER_ID)) {
      instance.addLayer({
        id: SHOPS_NAME_LAYER_ID,
        type: 'symbol',
        source: SHOPS_SOURCE_ID,
        minzoom: 9.5,
        layout: {
          visibility: 'none',
          'text-field': ['get', 'name'],
          'text-font': FONT_STACK,
          'text-size': ['interpolate', ['linear'], ['zoom'], 9.5, 12, 11, 13, 12, 14],
          'text-offset': [0, 1],
          'text-anchor': 'top',
          'text-optional': true,
          'text-max-width': 12
        },
        paint: {
          'text-color': '#ffffff',
          'text-opacity': ['case', ['==', ['get', 'isFilteredOut'], 1], 0.05, 1],
          'text-halo-color': 'rgba(0,0,0,0.8)',
          'text-halo-width': 1.2
        }
      });
    }
  };

  let prevMapForSetup: maplibregl.Map | null = null;
  let deferredModeLayersRaf: number | null = null;

  $effect(() => {
    const instance = map;
    if (!instance?.isStyleLoaded()) return;
    if (instance !== prevMapForSetup) {
      prevMapForSetup = instance;
      syncScene(instance);
      ensureMapLayers(instance, { deferVisuals: true });
      untrack(() => applyModeLayers(instance, mode));
      return;
    }
    const currentMode = untrack(() => mode);
    if (deferredModeLayersRaf !== null) cancelAnimationFrame(deferredModeLayersRaf);
    deferredModeLayersRaf = requestAnimationFrame(() => {
      deferredModeLayersRaf = null;
      if (map && map.isStyleLoaded()) {
        applyModeLayers(map, currentMode);
      }
    });
  });

  $effect(() => {
    const instance = map;
    const az = a;
    const po = p;
    if (!instance?.isStyleLoaded()) return;
    instance.setLight({
      anchor: 'map',
      intensity: 0.12,
      position: [1, az, po]
    });
    // Keep the Three.js enhancement layer in sync with MapLibre's sun.
    visualsLayer?.setSun(az, po);
    dayMapLayer?.setSun(az, po);
  });

  $effect(() => {
    const instance = map;
    if (!instance?.isStyleLoaded()) return;
    instance.setSky({ 'atmosphere-blend': getAtmosphereBlend() });
  });

  $effect(() => {
    const cloudShadowOpacity = globeFeatureSettings.visualLayers.cloudShadowOpacity;
    visualsLayer?.setCloudShadowOpacity(cloudShadowOpacity);
  });

  $effect(() => {
    const instance = map;
    if (!instance) return;
    // untrack mode so this effect doesn't re-run on mode changes;
    // setTextureDetail is also called on map move/zoom via syncVisualTextureDetail.
    untrack(() => visualsLayer?.setTextureDetail(instance.getZoom(), mode === 'fullscreen'));
  });

  // ---- Mode transition ----
  // Poll for mode changes via setTimeout instead of $effect to avoid
  // triggering Svelte's expensive synchronous flush cycle when `mode` changes.
  // The poll reads `mode` with `untrack()` so it creates zero reactive deps.
  let prevMode: 'landing' | 'fullscreen' | null = null;
  let modeTransitionRaf: number | null = null;
  let modePollTimer: ReturnType<typeof setTimeout> | null = null;

  const pollMode = () => {
    const currentMode = untrack(() => mode);
    if (prevMode !== null && prevMode !== currentMode) {
      const wasFullscreen = prevMode === 'fullscreen';
      prevMode = currentMode;
      const instance = untrack(() => map);

      if (instance) {
        // All MapLibre work deferred to RAF — zero blocking during Svelte flush
        if (modeTransitionRaf !== null) cancelAnimationFrame(modeTransitionRaf);
        modeTransitionRaf = requestAnimationFrame(() => {
          modeTransitionRaf = null;

          if (currentMode === 'fullscreen') {
            if (visualModeTimer) clearTimeout(visualModeTimer);
            const root = document.getElementById('globe-root');
            const mapEl = document.getElementById('globe-map-container');

            // ── Phase 1: Immediate ──
            // Fade out gradient blur and landing hero content right away.
            root?.classList.add('globe-exiting-landing');
            document.documentElement.classList.add('globe-exiting-landing');

            // ── Phase 2: After delay ──
            // Show sidebar and switch to fullscreen visual mode.
            const SIDEBAR_SHOW_DELAY_MS = 1000;
            visualModeTimer = setTimeout(() => {
              root?.classList.remove('globe-exiting-landing');
              root?.classList.replace('globe-visual-landing', 'globe-visual-fullscreen');
              mapEl?.classList.remove('cursor-pointer', 'landing-mode');
              document.documentElement.classList.remove('globe-exiting-landing');
            }, SIDEBAR_SHOW_DELAY_MS);

            sidebarReady = false;
            setTimeout(() => {
              sidebarReady = true;
            }, SIDEBAR_SHOW_DELAY_MS);
            labelLayersEnabled = false;
            applyLandingInteractionMode(instance, 'fullscreen');
            stopAutoRotation();
            flyToWithAnticipatedBasemap(
              instance,
              // FLYTO DURATION (ms) — should match or slightly exceed SIDEBAR_SHOW_DELAY_MS
              { center: [155, 45], zoom: 2, pitch: 0, bearing: 0, duration: 2000, essential: true }
            );
          } else if (currentMode === 'landing') {
            if (visualModeTimer) clearTimeout(visualModeTimer);
            const root = document.getElementById('globe-root');
            const mapEl = document.getElementById('globe-map-container');
            sidebarReady = false;

            // ── Phase 1: Immediate ──
            // Start fading out sidebar immediately.
            root?.classList.add('globe-exiting-fullscreen');

            // ── Phase 2: After delay ──
            // Switch to landing visual mode (sidebar hidden, gradient visible).
            // Synced with hero content in:fade (top bar at 300ms, hero at 400ms).
            // Gradient has 0.4s CSS transition → finishes ~600ms, just as hero appears.
            const LANDING_TRANSITION_DELAY_MS = wasFullscreen ? 200 : 0;
            visualModeTimer = setTimeout(() => {
              root?.classList.remove('globe-exiting-fullscreen');
              root?.classList.replace('globe-visual-fullscreen', 'globe-visual-landing');
              mapEl?.classList.add('cursor-pointer', 'landing-mode');
              if (pinnedShop !== null) pinnedShop = null;
              if (markerHoveredShop !== null) markerHoveredShop = null;
              pinnedMarkerId = null;
              hoveredMarkerId = null;
              if (filterState.regions) setGlobeRegions([]);
              if (sidebarOpen) sidebarOpen = false;
              sidebarCollapsed = false;
              // Re-assert the scroll-driven gradient opacity now that the
              // fullscreen/exiting !important overrides have been lifted, so
              // the blur/fade returns when back in landing mode.
              syncGradientToScrollRef?.();
            }, LANDING_TRANSITION_DELAY_MS);
            labelLayersEnabled = false;
            applyLandingInteractionMode(instance, 'landing');
            flyToWithAnticipatedBasemap(
              instance,
              // FLYTO DURATION (ms) for fullscreen→landing
              {
                center: [LANDING_LONGITUDE, LANDING_LATITUDE],
                zoom: LANDING_ZOOM,
                pitch: LANDING_PITCH,
                bearing: LANDING_BEARING,
                duration: wasFullscreen ? 1800 : 0,
                essential: true
              }
            );
            setTimeout(() => startAutoRotation(), wasFullscreen ? 1900 : 100);
          }
        });
      }
    }
    prevMode = untrack(() => mode);
    modePollTimer = setTimeout(pollMode, 100);
  };

  // Start polling in onMount (no reactive deps on mode)
  onMount(() => {
    prevMode = mode;
    // Don't set prevShopData here — let the poll detect the initial value
    // and trigger the first data load.
    // Apply correct visual mode immediately on mount
    const root = document.getElementById('globe-root');
    const mapEl = document.getElementById('globe-map-container');
    if (mode === 'fullscreen') {
      root?.classList.replace('globe-visual-landing', 'globe-visual-fullscreen');
      mapEl?.classList.remove('cursor-pointer', 'landing-mode');
      sidebarReady = true;
      labelLayersEnabled = true;
    }
    modePollTimer = setTimeout(pollMode, 100);
    return () => {
      if (modePollTimer !== null) {
        clearTimeout(modePollTimer);
        modePollTimer = null;
      }
      if (modeTransitionRaf !== null) {
        cancelAnimationFrame(modeTransitionRaf);
        modeTransitionRaf = null;
      }
      if (visualModeTimer !== null) {
        clearTimeout(visualModeTimer);
        visualModeTimer = null;
      }
    };
  });

  let reinitializeGlobe: (() => void) | null = null;

  let lastAppliedStyle: { locale: string; theme: ThemeMode } = {
    locale: getLocale(),
    theme: 'light'
  };

  // The globe renders the whole earth, so its style is selected once (the
  // location service returns the same global profile for any point) and the
  // adapter's request rewrites are reused across setStyle reloads.
  let styleAdapter: UnifiedGeoAdapter | null = null;

  const fetchGlobeStyle = async (
    locale: string,
    theme: ThemeMode,
    center: [number, number]
  ): Promise<maplibregl.StyleSpecification> => {
    const { profile, style: servedStyle } = await orpc.geo.mapStyle({
      longitude: center[0],
      latitude: center[1],
      theme,
      locale,
      scope: 'global'
    });
    const adapter = createMapLibreAdapter(profile as never, {
      localFonts: { stacks: ['Sora', 'Noto'], baseUrl: fromPath('/') }
    });
    adapter.registerProtocols();
    styleAdapter = adapter;
    return (await adapter.loadStyle(servedStyle)) as unknown as maplibregl.StyleSpecification;
  };

  const reloadMapStyle = async (locale: string, theme: ThemeMode) => {
    const instance = map;
    if (!instance || isMapStyleLoading) return;
    if (lastAppliedStyle.locale === locale && lastAppliedStyle.theme === theme) return;

    isMapStyleLoading = true;
    try {
      const center = instance.getCenter();
      const style = await fetchGlobeStyle(locale, theme, [center.lng, center.lat]);
      const zoom = instance.getZoom();
      const pitch = instance.getPitch();
      const bearing = instance.getBearing();
      lastAppliedStyle = { locale, theme };
      instance.setStyle(style);
      // The replacement adapter must re-attach to the live map.
      styleAdapter?.observeMap(instance);
      instance.once('style.load', () => {
        instance.jumpTo({ center, zoom, pitch, bearing });
        instance.setProjection({ type: 'globe' });
      });
    } catch (cause) {
      console.warn('Failed to reload the map style:', cause);
    } finally {
      isMapStyleLoading = false;
    }
  };

  $effect(() => {
    void currentLocale;
    void currentTheme;
    untrack(() => {
      void reloadMapStyle(currentLocale, currentTheme);
    });
  });

  $effect(() => {
    void globeFeatureSettingsKey;
    untrack(() => reinitializeGlobe?.());
  });

  $effect(() => {
    void globeVisualSettingsKey;
    untrack(() => {
      if (visualsLayer) {
        applyVisualsDevSettings(visualsLayer);
      }
      if (dayMapLayer) {
        dayMapLayer.setSun(a, p);
        dayMapLayer.setMeshVisible('dayMap', globeFeatureSettings.visualLayers.dayMap);
      }
    });
  });

  onMount(() => {
    if (!mapContainer) return;

    syncResponsiveFlags();

    if (sidebarSize.w === undefined) {
      sidebarSize.w = Math.min(400, Math.max(window.innerWidth * 0.3, 280));
    }

    if (sidebarSize.h === undefined) {
      sidebarSize.h = window.innerHeight - sidebarPos.y - sidebarPos.x;
    }
    let cleanupMap: (() => void) | undefined;
    let destroyed = false;

    currentTheme =
      document.documentElement.getAttribute('data-theme') === 'forest' ? 'dark' : 'light';
    const handleThemeChange = (event: Event) => {
      const mode = (event as CustomEvent).detail as ThemeMode;
      if (mode === 'light' || mode === 'dark') currentTheme = mode;
    };
    window.addEventListener('nearcade-theme-change', handleThemeChange);

    // Dev-only FPS monitor and benchmark controls.
    let fpsInterval: number | undefined;
    if (import.meta.env.DEV) {
      const monitor = new FpsMonitor();
      fpsMonitor = monitor;
      monitor.start();
      fpsInterval = window.setInterval(() => {
        if (destroyed) return;
        currentFps = monitor.getCurrentFps();
        avgFps = monitor.getAverageFps();
      }, 500);
    }

    type CameraSnapshot = {
      center: maplibregl.LngLat;
      zoom: number;
      pitch: number;
      bearing: number;
    };

    const initializeMap = async (cameraSnapshot?: CameraSnapshot) => {
      const featureSettingsKey = globeFeatureSettingsKey;

      if (destroyed || !mapContainer || featureSettingsKey !== globeFeatureSettingsKey) return;

      isMapStyleLoading = true;
      const initialCenter: [number, number] = cameraSnapshot?.center
        ? [cameraSnapshot.center.lng, cameraSnapshot.center.lat]
        : mode === 'landing'
          ? [LANDING_LONGITUDE, LANDING_LATITUDE]
          : [155, 45];
      // The globe covers the whole earth, so any center resolves to the same
      // global profile; the camera restore below re-applies the snapshot.
      const style = await fetchGlobeStyle(currentLocale, currentTheme, initialCenter);
      isMapStyleLoading = false;
      lastAppliedStyle = { locale: currentLocale, theme: currentTheme };
      if (destroyed || !mapContainer || featureSettingsKey !== globeFeatureSettingsKey) return;

      const instance = new maplibregl.Map({
        container: mapContainer,
        style,
        center:
          cameraSnapshot?.center ??
          (mode === 'landing' ? [LANDING_LONGITUDE, LANDING_LATITUDE] : [155, 45]),
        zoom: cameraSnapshot?.zoom ?? (mode === 'landing' ? LANDING_ZOOM : 2),
        pitch: cameraSnapshot?.pitch ?? (mode === 'landing' ? LANDING_PITCH : 0),
        bearing: cameraSnapshot?.bearing ?? (mode === 'landing' ? LANDING_BEARING : 0),
        pixelRatio: getGlobePixelRatio(),
        transformRequest: (url, resourceType) =>
          styleAdapter?.transformRequest(url, resourceType) ?? { url },
        attributionControl: false,
        canvasContextAttributes: getCanvasContextAttributes()
      });
      map = instance;
      // The fresh adapter keeps the attribution in step with this map's view.
      styleAdapter?.observeMap(instance);
      applyLandingInteractionMode(instance, mode);

      // Register style.load IMMEDIATEALLY after construction — when passing a
      // style object, MapLibre may fire style.load synchronously during the
      // constructor, so the listener must be registered before any other code.
      const syncStyle = () => {
        if (!instance.getLayer('globe-visuals')) visualsLayer = null;
        if (!instance.getLayer('globe-daymap')) dayMapLayer = null;
        syncScene(instance);

        ensureMapLayers(instance, { deferVisuals: true });
        syncGlobeTextureLayerOrder(instance);
        applyModeLayers(instance, mode);
        const markersData = markers;
        const highlightedIds = highlightedMarkerIds;
        if (markersData) {
          const src = instance.getSource(SHOPS_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
          if (src) {
            src.setData({
              type: 'FeatureCollection',
              features: markersData.map((entry) => ({
                type: 'Feature' as const,
                geometry: {
                  type: 'Point' as const,
                  coordinates: [entry.location.longitude, entry.location.latitude]
                },
                properties: {
                  key: `${entry.id}`,
                  density: entry.density,
                  isFilteredOut: highlightedIds?.has(entry.id) ? 0 : highlightedIds ? 1 : 0,
                  name: entry.name.replace('（', '(').replace('）', ')')
                }
              }))
            });
          }
        }
        const hoverKey = hoveredMarkerId != null ? `${hoveredMarkerId}` : '';
        if (instance.getLayer(SHOPS_ACTIVE_LAYER_ID)) {
          instance.setFilter(SHOPS_ACTIVE_LAYER_ID, ['==', ['get', 'key'], hoverKey]);
        }
        const pinnedKey = pinnedMarkerId != null ? `${pinnedMarkerId}` : '';
        if (instance.getLayer(SHOPS_PINNED_LAYER_ID)) {
          instance.setFilter(SHOPS_PINNED_LAYER_ID, ['==', ['get', 'key'], pinnedKey]);
        }

        // If deferred scheduling was skipped or canceled, force one retry.
        // Wait until the route transition is very likely over before paying the
        // shader-compile / texture-upload cost of the visuals layer.
        window.setTimeout(() => {
          if (destroyed || map !== instance) return;
          if (!instance.getLayer('globe-visuals')) {
            if (instance.isStyleLoaded()) {
              ensureVisualsLayer(instance);
            } else {
              scheduleDeferredVisualsLayer(instance);
            }
          }
        }, 2500);
      };

      // Register style.load immediately after defining syncStyle.
      instance.on('style.load', syncStyle);

      navigationControl = new maplibregl.NavigationControl();
      instance.addControl(navigationControl, 'top-right');
      instance.addControl(
        new maplibregl.AttributionControl({ compact: true, customAttribution: '' })
      );

      const handleMoveEnd = () => {
        if (mode === 'fullscreen') {
          // Reveal labels only once the camera has settled so glyph loading
          // does not contend with the transition animation.
          labelLayersEnabled = true;
          syncVisualTextureDetail(instance, true);
          return;
        }
        syncVisualTextureDetail(instance, true);
      };

      const handleZoom = () => {
        // Record the current zoom but defer KTX2 decode/GPU uploads until
        // moveend; texture work must not contend with camera animation.
        syncVisualTextureDetail(instance);
      };

      let landingDragOccurred = false;

      const handleClick = (event: maplibregl.MapMouseEvent) => {
        if ((event.originalEvent as Event & { _shopHandled?: boolean })._shopHandled) return;

        if (mode === 'landing') {
          if (!landingDragOccurred) void goto(resolve('/globe'));
          return;
        }

        // In shop location pick mode, clicking sets the pending coordinates.
        if (shopLocationPickMode) {
          const { lat, lng } = event.lngLat;
          pendingShopCoords = { lat, lng };
          // Place / move the marker
          if (shopPickMarker) {
            shopPickMarker.setLngLat([lng, lat]);
          } else {
            shopPickMarker = new maplibregl.Marker({ color: '#22c55e' })
              .setLngLat([lng, lat])
              .addTo(instance);
          }
          return;
        }

        pinnedShop = null;
        markerHoveredShop = null;
        pinnedMarkerId = null;
        hoveredMarkerId = null;
        // Clicking the map re-anchors the sidebar; the region drilled into is
        // dropped the same way, so the list around the new point is unfiltered
        // by region while every other filter dimension stays in force.
        setGlobeRegions([]);
        const { lat, lng } = event.lngLat;
        sidebarOrigin = { lat, lng };
      };

      const handleMouseMove = (e: MouseEvent) => {
        cursorPos = { x: e.clientX, y: e.clientY };
      };

      const handleShopMouseMove = (e: maplibregl.MapLayerMouseEvent) => {
        instance.getCanvas().style.cursor = 'pointer';
        if (pinnedMarkerId != null) return;
        if (e.features && e.features[0]) {
          const key = e.features[0].properties?.key as string | undefined;
          if (key) {
            const id = parseInt(key, 10);
            hoveredMarkerId = id;
            const cached = shopDetailsCache.get(id);
            if (cached) {
              markerHoveredShop = cached;
            } else {
              markerHoveredShop = null;
              void fetchShopDetail(id).then((detail) => {
                if (hoveredMarkerId === id) markerHoveredShop = detail;
              });
            }
          }
        }
      };

      const handleShopMouseLeave = () => {
        instance.getCanvas().style.cursor = '';
        if (pinnedMarkerId == null) {
          markerHoveredShop = null;
          hoveredMarkerId = null;
        }
      };

      const handleShopClick = (e: maplibregl.MapLayerMouseEvent) => {
        if ((e.originalEvent as Event & { _shopHandled?: boolean })._shopHandled) return;
        (e.originalEvent as Event & { _shopHandled?: boolean })._shopHandled = true;
        if (e.features && e.features[0]) {
          const key = e.features[0].properties?.key as string | undefined;
          if (key) {
            const entry = markerLookup.get(key);
            if (entry) {
              if (mode === 'landing') {
                goto(resolve('/globe'));
                return;
              }
              if (pinnedMarkerId === entry.id) {
                pinnedShop = null;
                pinnedMarkerId = null;
                markerHoveredShop = null;
                hoveredMarkerId = null;
              } else {
                if (!isShopInCurrentFilter(entry.id)) {
                  searchQuery = '';
                  applyGlobeFilter(emptyShopFilterState());
                }
                // Pinning fills the region filter with the shop's region; it
                // resolves from the cache when there and otherwise as soon as
                // the detail arrives, so both paths end in the same state.
                pinShop(entry);
              }
            }
          }
        }
      };

      const handleMouseDown = () => {
        if (mode !== 'landing') return;
        landingDragOccurred = false;
        stopAutoRotation();
      };
      const handleMouseUp = () => {
        if (mode !== 'landing') return;
        startAutoRotation();
      };
      const handleDragStart = () => {
        if (mode === 'landing') landingDragOccurred = true;
      };
      const handleDragEnd = () => {
        if (mode === 'landing') startAutoRotation();
      };

      instance.on('moveend', handleMoveEnd);
      instance.on('zoom', handleZoom);
      instance.on('click', handleClick);
      instance.on('mousedown', handleMouseDown);
      instance.on('mouseup', handleMouseUp);
      instance.on('dragstart', handleDragStart);
      instance.on('dragend', handleDragEnd);
      for (const layerId of [
        SHOPS_LAYER_ID,
        SHOPS_ACTIVE_LAYER_ID,
        SHOPS_PINNED_LAYER_ID,
        SHOPS_NAME_LAYER_ID
      ]) {
        instance.on('mousemove', layerId, handleShopMouseMove);
        instance.on('mouseleave', layerId, handleShopMouseLeave);
        instance.on('click', layerId, handleShopClick);
      }
      window.addEventListener('mousemove', handleMouseMove);

      const handleViewportResize = () => {
        syncResponsiveFlags();
        sidebarPos = clampSidebarPos(sidebarPos.x, sidebarPos.y);
        if (!sidebarCollapsed && sidebarSize.w !== undefined) {
          sidebarSize.w = Math.min(sidebarSize.w, window.innerWidth - sidebarPos.x);
        }
        if (sidebarSize.h !== undefined) {
          sidebarSize.h = Math.min(sidebarSize.h, window.innerHeight - sidebarPos.y);
        }
      };
      const resizeObserver = new ResizeObserver(handleViewportResize);
      resizeObserver.observe(mapContainer);
      window.addEventListener('resize', handleViewportResize);

      if (mode === 'landing') {
        prevMode = 'landing';
        startAutoRotation();
      } else {
        prevMode = 'fullscreen';
      }

      const dispose = () => {
        stopAutoRotation();
        cancelDeferredVisualsLayer();
        instance.off('style.load', syncStyle);
        instance.off('moveend', handleMoveEnd);
        instance.off('zoom', handleZoom);
        instance.off('click', handleClick);
        instance.off('mousedown', handleMouseDown);
        instance.off('mouseup', handleMouseUp);
        instance.off('dragstart', handleDragStart);
        instance.off('dragend', handleDragEnd);
        for (const layerId of [
          SHOPS_LAYER_ID,
          SHOPS_ACTIVE_LAYER_ID,
          SHOPS_PINNED_LAYER_ID,
          SHOPS_NAME_LAYER_ID
        ]) {
          instance.off('mousemove', layerId, handleShopMouseMove);
          instance.off('mouseleave', layerId, handleShopMouseLeave);
          instance.off('click', layerId, handleShopClick);
        }
        window.removeEventListener('mousemove', handleMouseMove);
        window.removeEventListener('resize', handleViewportResize);
        resizeObserver.disconnect();
        instance.remove();
        navigationControl = null;
        if (map === instance) map = undefined;
      };

      if (destroyed) {
        dispose();
        return;
      }
      cleanupMap = dispose;
    };

    reinitializeGlobe = () => {
      const instance = map;
      const cameraSnapshot = instance
        ? {
            center: instance.getCenter(),
            zoom: instance.getZoom(),
            pitch: instance.getPitch(),
            bearing: instance.getBearing()
          }
        : undefined;
      cleanupMap?.();
      cleanupMap = undefined;
      visualsLayer = null;
      dayMapLayer = null;
      navigationControl = null;
      markerHoveredShop = null;
      pinnedShop = null;
      hoveredMarkerId = null;
      pinnedMarkerId = null;
      void initializeMap(cameraSnapshot);
    };

    startBenchmark = () => {
      const instance = map;
      const monitor = fpsMonitor;
      if (!instance || !monitor || benchmarkRunning) return;

      benchmarkRunning = true;
      benchmarkProgress = 0;
      benchmarkResult = null;
      benchmarkAbortController = new AbortController();
      stopAutoRotation();

      void runGlobeBenchmark(instance, {
        fpsMonitor: monitor,
        onProgress: (progress) => {
          benchmarkProgress = progress;
        },
        signal: benchmarkAbortController.signal
      })
        .then((result) => {
          benchmarkResult = result;
        })
        .catch((error: unknown) => {
          console.error('[GlobeBenchmark] failed', error);
        })
        .finally(() => {
          benchmarkRunning = false;
          benchmarkAbortController = null;
          if (!destroyed && fpsMonitor) {
            currentFps = fpsMonitor.getCurrentFps();
            avgFps = fpsMonitor.getAverageFps();
          }
        });
    };

    stopBenchmark = () => {
      benchmarkAbortController?.abort();
      benchmarkAbortController = null;
    };

    reinitializeGlobe();

    const refreshInterval = setInterval(() => {
      viewTime = new Date();

      // Refresh markers only (lightweight). Density updates propagate
      // into cached details in-place without clearing the cache, so
      // the sidebar stays functional across refreshes.
      lazyMarkersPromise = null;
      globeDataRefreshToken += 1;
    }, 60_000);

    // In landing mode, the bottom gradient blur/fade belongs visually to the
    // hero content: as the user scrolls down it must travel with the hero and
    // eventually leave the viewport, while the globe canvas itself stays put.
    // The blur layers use backdrop-filter, which samples the *backdrop* (the
    // fixed map canvas), so we cannot simply translate the whole gradient
    // container — that would smear the blurred region across the wrong part of
    // the map. Instead we:
    //   1. fade the blur/fade layers out over the first ~35vh of scrolling;
    //   2. only translate a *solid* base-color floor (no backdrop-filter) that
    //      rises with the scrolled content and keeps covering the globe below
    //      the fold, so the blur layers never have to sample page content.
    let scrollGradientRaf: number | null = null;
    const GRADIENT_FADE_SCROLL_VH = 0.35;

    // Single source of truth for the scroll-driven gradient state. Exposed so
    // mode transitions can re-assert it after the CSS !important overrides are
    // lifted (otherwise the inline opacity can get stuck at 0 and the gradient
    // never comes back when scrolling to the top / re-entering landing mode).
    const syncGradientToScroll = () => {
      const gradient = document.getElementById('globe-bottom-gradient');
      const floor = document.getElementById('globe-scroll-floor');
      if (untrack(() => mode) !== 'landing') return;
      const scrollY = window.scrollY;
      const vh = window.innerHeight;
      const fadeProgress = Math.min(scrollY / (vh * GRADIENT_FADE_SCROLL_VH), 1);
      if (floor) {
        floor.style.transform = `translate3d(0, ${-scrollY}px, 0)`;
      }
      if (gradient) {
        gradient.style.opacity = `${1 - fadeProgress}`;
        // While fully faded out it must not swallow clicks/wheel events.
        gradient.style.pointerEvents = fadeProgress >= 1 ? 'none' : '';
      }
    };
    // Register for mode transitions.
    syncGradientToScrollRef = syncGradientToScroll;

    const handleLandingScroll = () => {
      if (scrollGradientRaf !== null) return;
      scrollGradientRaf = requestAnimationFrame(() => {
        scrollGradientRaf = null;
        syncGradientToScroll();
      });
    };
    if (mode === 'landing') {
      syncGradientToScroll();
      window.addEventListener('scroll', handleLandingScroll, { passive: true });
    }

    return () => {
      destroyed = true;
      window.removeEventListener('nearcade-theme-change', handleThemeChange);
      window.removeEventListener('scroll', handleLandingScroll);
      if (scrollGradientRaf !== null) {
        cancelAnimationFrame(scrollGradientRaf);
        scrollGradientRaf = null;
      }
      syncGradientToScrollRef = null;
      const gradient = document.getElementById('globe-bottom-gradient');
      if (gradient) {
        gradient.style.opacity = '';
        gradient.style.pointerEvents = '';
      }
      const floor = document.getElementById('globe-scroll-floor');
      if (floor) floor.style.transform = '';
      reinitializeGlobe = null;
      startBenchmark = null;
      stopBenchmark?.();
      stopBenchmark = null;
      fpsMonitor?.stop();
      fpsMonitor = null;
      clearInterval(fpsInterval);
      if (deferredModeLayersRaf !== null) {
        cancelAnimationFrame(deferredModeLayersRaf);
        deferredModeLayersRaf = null;
      }
      cancelDeferredVisualsLayer();
      cleanupMap?.();
      clearInterval(refreshInterval);
    };
  });
</script>

<!-- ================================================================
     Fixed globe container – always behind page content
     ================================================================ -->
<div
  id="globe-root"
  class="globe-visual-landing pointer-events-none fixed inset-0 z-0 overflow-hidden"
>
  <!-- Map canvas fills entire area -->
  <div
    id="globe-map-container"
    bind:this={mapContainer}
    class="landing-mode pointer-events-auto h-full w-full cursor-pointer"
  ></div>

  <!-- ---- Bottom gradient fade (landing mode only) ----
       A simple color gradient from bg-base-100 at the bottom fading to
       transparent above. No backdrop-filter — the gradient alone provides
       a clean visual transition into the page content without GPU
       compositor overhead. -->
  <div
    id="globe-bottom-gradient"
    class="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-[70vh]"
  >
    <!-- Solid bg-base-100 floor occupying the bottom 30 vh -->
    <div class="bg-base-100 absolute inset-x-0 bottom-0 h-[30vh]"></div>
    <!-- Gradient fade from bg-base-100 (bottom) to transparent (top) for the next 40 vh -->
    <div
      class="from-base-100 absolute inset-x-0 bottom-[30vh] h-[40vh] bg-linear-to-t to-transparent"
    ></div>
  </div>

  <!-- ================================================================
       Sidebar (fullscreen mode only)
       Always rendered to avoid DOM teardown/recreation during transitions.
       Hidden via CSS when not in fullscreen mode.
       ================================================================ -->
  {#if mode === 'fullscreen' && sidebarEnabled && sidebarReady}
    {#snippet sidebarContent()}
      <!-- Region header – acts as drag handle on desktop -->
      <div
        role="none"
        class="border-base-300 shrink-0 border-b not-md:p-4 md:select-none {sidebarCollapsed
          ? 'md:border-b-0 md:p-2.5'
          : 'md:p-4'}"
        class:md:cursor-grabbing={isDraggingSidebar && !sidebarCollapsed}
        class:md:cursor-grab={!isDraggingSidebar && !sidebarCollapsed}
        onpointerdown={startSidebarDrag}
        onpointermove={moveSidebarDrag}
        onpointerup={stopSidebarDrag}
        style="touch-action: none;"
      >
        <div class="flex flex-row-reverse items-start justify-between gap-2">
          <button
            type="button"
            class="btn btn-circle btn-ghost shrink-0 md:hidden"
            aria-label={m.close()}
            onclick={() => (sidebarOpen = false)}
          >
            <i class="fa-solid fa-xmark"></i>
          </button>
          <button
            type="button"
            class="btn btn-circle btn-ghost btn-sm hidden shrink-0 md:inline-flex"
            aria-label={sidebarCollapsed ? m.expand_sidebar() : m.collapse_sidebar()}
            onclick={sidebarCollapsed ? expandSidebar : collapseSidebar}
          >
            <i class="fa-solid {sidebarCollapsed ? 'fa-angles-right' : 'fa-angles-left'}"></i>
          </button>
          <div class="min-w-0" class:md:hidden={sidebarCollapsed}>
            <h2 class="truncate text-2xl font-bold">{regionTitle}</h2>
            {#if regionHierarchy.length > 0}
              <p
                class="text-base-content/60 mt-0.5 flex flex-wrap items-baseline gap-x-1.25 text-sm"
              >
                {#each regionHierarchy as item, i (i)}
                  {#if i > 0}
                    <span class="select-none">›</span>
                  {/if}
                  <button
                    class="cursor-pointer underline decoration-transparent decoration-1 underline-offset-3 transition-colors hover:text-white hover:decoration-white"
                    onclick={() => {
                      setGlobeRegions([item.id]);
                    }}
                  >
                    {item.label}
                  </button>
                {/each}
              </p>
            {/if}
          </div>
        </div>
      </div>

      <!-- Content (hidden when collapsed on desktop) -->
      <div class="flex flex-1 flex-col overflow-hidden" class:md:hidden={sidebarCollapsed}>
        <!-- Search + game filters -->
        <div class="border-base-300 border-b p-3">
          <div class="flex gap-2">
            <button
              type="button"
              class="btn btn-soft hover:btn-accent transition-colors"
              class:btn-primary={hasStructuredFilter}
              aria-label={m.filter_title()}
              onclick={() => (filterPanelOpen = true)}
            >
              <i class="fa-solid fa-filter"></i>
              {#if hasStructuredFilter}
                <span class="badge badge-xs">{countActiveFilters(filterState)}</span>
              {/if}
            </button>

            <div class="relative flex-1">
              <i
                class="fa-solid fa-search text-base-content/40 pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-xs"
              ></i>
              <input
                type="text"
                bind:value={searchQuery}
                placeholder={m.search_arcades_placeholder()}
                class="input input-bordered w-full pl-7"
              />
            </div>
            <div class="dropdown dropdown-end">
              <button
                type="button"
                tabindex="0"
                class="btn btn-circle btn-soft transition-colors"
                aria-label={m.more_actions()}
                title={m.more_actions()}
              >
                <i class="fa-solid fa-ellipsis"></i>
              </button>
              <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
              <ul
                tabindex="0"
                class="dropdown-content menu bg-base-300 rounded-box z-10 w-56 p-2 shadow"
              >
                <li>
                  <button onclick={enterShopLocationPickMode}>
                    <i class="fa-solid fa-plus"></i>
                    {m.create_shop()}
                  </button>
                </li>
              </ul>
            </div>
          </div>
        </div>

        <!-- Shop list -->
        <div class="flex-1 space-y-2 overflow-y-auto p-3">
          {#if !allDetailsLoaded}
            <div class="flex justify-center py-8">
              <span class="loading loading-spinner loading-md"></span>
            </div>
          {:else if filteredShops !== null && filteredShops.length === 0}
            <p class="text-base-content/60 py-6 text-center text-sm">{m.no_shops_found()}</p>
          {:else if filteredShops !== null}
            {#if sidebarReady}
              {#each filteredShops as entry (entry.id)}
                {@const shop = shopDetailsCache.get(entry.id)}
                {@const cardKey = `${entry.id}`}
                {@const isPinned = pinnedMarkerId === entry.id}
                {#if shop}
                  <div
                    bind:this={() => cardRefs.get(cardKey), (v) => cardRefs.set(cardKey, v)}
                    class="rounded-xl transition-all {isPinned
                      ? '[&>*:first-child]:not-hover:border-accent/60'
                      : ''}"
                  >
                    <ShopCard
                      {shop}
                      interactive
                      mobileButtons
                      onclick={() => {
                        const markerEntry = markerLookup.get(`${entry.id}`);
                        if (markerEntry) pinShop(markerEntry);
                      }}
                    />
                  </div>
                {/if}
              {/each}
              {#if sidebarHasMore}
                <div bind:this={listSentinelEl} class="flex justify-center py-4">
                  {#if sidebarPageLoading}
                    <span class="loading loading-spinner loading-sm"></span>
                  {/if}
                </div>
              {/if}
            {:else}
              <div class="flex justify-center py-8">
                <span class="loading loading-spinner loading-md"></span>
              </div>
            {/if}
          {/if}
        </div>

        <!-- Resize handle (desktop only) -->
        <div
          role="separator"
          aria-label="Resize sidebar"
          class="pointer-events-auto absolute right-0 bottom-0 z-30 hidden h-5 w-5 cursor-se-resize opacity-20 transition-opacity hover:opacity-60 md:block"
          style="touch-action: none;"
          onpointerdown={startSidebarResize}
          onpointermove={moveSidebarResize}
          onpointerup={stopSidebarResize}
        >
          <svg viewBox="0 0 10 10" fill="currentColor" class="h-full w-full">
            <path d="M10 0L0 10h10V0z" />
          </svg>
        </div>
      </div>
    {/snippet}

    <!-- Desktop sidebar -->
    <aside
      id="globe-sidebar"
      transition:slide
      class="bg-base-200/70 border-base-300 pointer-events-auto absolute z-20 hidden flex-col overflow-hidden border shadow-lg backdrop-blur-xl
             md:top-(--globe-sidebar-top) md:left-(--globe-sidebar-left) md:flex md:h-(--globe-sidebar-height) md:w-(--globe-sidebar-width) md:rounded-xl md:transition-[width,height] md:duration-300 md:ease-out
             {sidebarCollapsed ? 'md:h-[52px] md:w-[52px]' : ''}"
      style="{getSidebarCssVars()}; contain: layout paint style"
    >
      {@render sidebarContent()}
    </aside>

    <!-- Mobile: bottom sheet drawer -->
    <Drawer
      bind:open={sidebarOpen}
      snapPoints={[0.12, 0.5, 0.85]}
      initialSnap={1}
      class="bg-base-200/70 border-base-300 z-20 border shadow-lg backdrop-blur-xl"
    >
      {@render sidebarContent()}
    </Drawer>

    <!-- Mobile sidebar toggle -->
    <button
      id="globe-mobile-toggle"
      type="button"
      class="bg-base-200/80 border-base-300 hover:border-success pointer-events-auto absolute bottom-4 left-4 z-10 flex cursor-pointer items-center gap-2 rounded-full border px-4 py-2 shadow-lg backdrop-blur-sm transition md:hidden"
      aria-label={regionTitle}
      onclick={() => (sidebarOpen = !sidebarOpen)}
    >
      <i class="fa-solid fa-list text-sm"></i>
      <span class="text-sm font-medium">{regionTitle}</span>
      {#if sidebarTotalCount !== null}
        <span class="badge badge-soft badge-primary badge-xs">
          {#if sidebarApproximateTotal}≈&nbsp;{/if}{sidebarTotalCount}
        </span>
      {/if}
    </button>

    <!-- Desktop: pinned shop interactive card at bottom-right -->
    {#if pinnedShop && !isCompactViewport}
      <div
        id="globe-pinned-card"
        class="pointer-events-auto absolute right-4 bottom-4 z-10 max-w-110 shadow-xl"
      >
        <div class="relative">
          <button
            type="button"
            class="btn btn-circle btn-ghost btn-xs absolute top-2 right-2 z-10"
            aria-label={m.close()}
            onclick={() => {
              pinnedShop = null;
              pinnedMarkerId = null;
              markerHoveredShop = null;
              hoveredMarkerId = null;
            }}
          >
            <i class="fa-solid fa-xmark text-xs"></i>
          </button>
          <ShopCard shop={pinnedShop} interactive />
        </div>
      </div>
    {/if}
  {/if}

  <ShopFilterPanel
    bind:open={filterPanelOpen}
    applied={filterState}
    {regionLabels}
    onapply={applyGlobeFilter}
    onclose={() => (filterPanelOpen = false)}
  />

  {#if markerHoveredShop && !isCoarsePointer}
    <div
      class="pointer-events-none fixed z-50 w-80"
      style="left: {cursorPos.x + 15}px; top: {cursorPos.y + 15}px;"
    >
      <ShopCard shop={markerHoveredShop} />
    </div>
  {/if}

  <!-- ================================================================
       Shop location pick mode overlay
       ================================================================ -->
  {#if shopLocationPickMode}
    <div class="pointer-events-none absolute inset-0 z-30">
      <!-- Instruction banner at the top -->
      <div
        class="bg-base-100/90 border-base-300 pointer-events-auto absolute inset-x-0 top-16 mx-auto flex w-fit max-w-sm items-center gap-3 rounded-xl border
               px-3 py-2 shadow-lg backdrop-blur-sm"
      >
        <i class="fa-solid fa-crosshairs text-success text-lg"></i>
        <p class="text-sm font-medium">{m.shop_pick_location_hint()}</p>
      </div>

      <!-- Confirm / cancel bar at the bottom -->
      <div
        class="bg-base-100/90 border-base-300 pointer-events-auto absolute inset-x-0 bottom-12 mx-auto flex w-fit items-center gap-3 rounded-xl border
               px-3 py-2 shadow-lg backdrop-blur-sm"
      >
        {#if pendingShopCoords}
          <span class="font-mono text-xs opacity-60">
            {pendingShopCoords.lat.toFixed(5)}, {pendingShopCoords.lng.toFixed(5)}
          </span>
        {/if}
        <button
          class="btn btn-success btn-sm"
          disabled={!pendingShopCoords}
          onclick={confirmShopLocation}
        >
          <i class="fa-solid fa-check"></i>
          {m.confirm()}
        </button>
        <button class="btn btn-ghost btn-sm" onclick={exitShopLocationPickMode}>
          <i class="fa-solid fa-xmark"></i>
          {m.cancel()}
        </button>
      </div>
    </div>
  {/if}

  <!-- ================================================================
       Dev panel (DEV mode only)
       ================================================================ -->
  {#if import.meta.env.DEV}
    <div
      id="globe-dev-panel"
      class="bg-base-200/70 pointer-events-auto absolute top-3 z-10 flex max-w-xs min-w-64 flex-col gap-3 rounded-md p-3 text-sm shadow-lg backdrop-blur-sm"
    >
      <p class="text-xs font-semibold tracking-wide uppercase opacity-60">Globe / Time</p>
      <div class="flex flex-col gap-1 px-2">
        <label for="viewtime" class="text-xs leading-none">Time (local)</label>
        <input
          type="datetime-local"
          id="viewtime"
          class="input input-xs w-full"
          value={toDatetimeLocalValue(viewTime)}
          oninput={(e) => {
            const v = (e.target as HTMLInputElement).value;
            if (v) viewTime = new Date(v);
          }}
        />
        <button
          class="btn btn-xs mt-1"
          onclick={() => {
            viewTime = new Date();
          }}>Now</button
        >
      </div>

      <!-- Render layers section -->
      <div class="border-base-content/15 flex flex-col gap-1.5 border-t px-2 pt-2">
        <p class="text-xs font-semibold tracking-wide uppercase opacity-60">Visual layers</p>
        {#snippet layerToggle(
          label: string,
          desc: string,
          checked: boolean,
          onchange: (v: boolean) => void
        )}
          <label class="flex cursor-pointer items-center justify-between gap-3 text-xs">
            <span class="flex flex-col gap-0">
              <span class="font-medium">{label}</span>
              <span class="opacity-50">{desc}</span>
            </span>
            <input
              type="checkbox"
              class="checkbox checkbox-xs checked:checkbox-primary hover:checkbox-accent border-2 transition-colors"
              {checked}
              onchange={(e) => onchange((e.target as HTMLInputElement).checked)}
            />
          </label>
        {/snippet}
        {@render layerToggle(
          'Specular sunlight',
          'Ocean glint shader',
          globeFeatureSettings.visualLayers.specular,
          (v) =>
            updateGlobeFeatureSettings((settings) => ({
              ...settings,
              visualLayers: { ...settings.visualLayers, specular: v }
            }))
        )}
        {@render layerToggle(
          'Night lights',
          'City lights overlay',
          globeFeatureSettings.visualLayers.nightLights,
          (v) =>
            updateGlobeFeatureSettings((settings) => ({
              ...settings,
              visualLayers: { ...settings.visualLayers, nightLights: v }
            }))
        )}
        {@render layerToggle(
          'Atmosphere',
          'Built-in sky + Three.js rim',
          globeFeatureSettings.visualLayers.atmosphere,
          (v) =>
            updateGlobeFeatureSettings((settings) => ({
              ...settings,
              visualLayers: { ...settings.visualLayers, atmosphere: v }
            }))
        )}
        {@render layerToggle(
          'Clouds',
          'Cloud texture overlay',
          globeFeatureSettings.visualLayers.clouds,
          (v) =>
            updateGlobeFeatureSettings((settings) => ({
              ...settings,
              visualLayers: { ...settings.visualLayers, clouds: v }
            }))
        )}
        {@render layerToggle(
          'Cloud shadows',
          'Sun-cast cloud shadows',
          globeFeatureSettings.visualLayers.cloudShadows,
          (v) =>
            updateGlobeFeatureSettings((settings) => ({
              ...settings,
              visualLayers: { ...settings.visualLayers, cloudShadows: v }
            }))
        )}
        {#if globeFeatureSettings.visualLayers.cloudShadows}
          <label class="flex flex-col gap-1 pl-3 text-xs">
            <span class="flex items-center justify-between">
              <span class="opacity-70">Shadow opacity</span>
              <span class="font-mono opacity-70"
                >{globeFeatureSettings.visualLayers.cloudShadowOpacity.toFixed(2)}</span
              >
            </span>
            <input
              type="range"
              min="0"
              max="1"
              step="0.01"
              class="range range-xs"
              value={globeFeatureSettings.visualLayers.cloudShadowOpacity}
              oninput={(e) => {
                const cloudShadowOpacity = Number((e.target as HTMLInputElement).value);
                updateGlobeFeatureSettings((settings) => ({
                  ...settings,
                  visualLayers: { ...settings.visualLayers, cloudShadowOpacity }
                }));
              }}
            />
          </label>
        {/if}
        {@render layerToggle(
          'Day map',
          'Daytime surface texture',
          globeFeatureSettings.visualLayers.dayMap,
          (v) =>
            updateGlobeFeatureSettings((settings) => ({
              ...settings,
              visualLayers: { ...settings.visualLayers, dayMap: v }
            }))
        )}
      </div>

      <!-- Map overlays section -->
      <div class="border-base-content/15 flex flex-col gap-1.5 border-t px-2 pt-2">
        <p class="text-xs font-semibold tracking-wide uppercase opacity-60">Map overlays</p>
        <label class="flex cursor-pointer items-center justify-between gap-3 text-xs">
          <span class="flex flex-col gap-0">
            <span class="font-medium">Shop markers</span>
            <span class="opacity-50">Circle markers and name labels</span>
          </span>
          <input
            type="checkbox"
            class="checkbox checkbox-xs checked:checkbox-primary hover:checkbox-accent border-2 transition-colors"
            checked={globeFeatureSettings.mapOverlays.shopMarkers}
            onchange={(e) => {
              const shopMarkers = (e.target as HTMLInputElement).checked;
              updateGlobeFeatureSettings((settings) => ({
                ...settings,
                mapOverlays: { ...settings.mapOverlays, shopMarkers }
              }));
            }}
          />
        </label>

        <label class="flex cursor-pointer items-center justify-between gap-3 text-xs">
          <span class="flex flex-col gap-0">
            <span class="font-medium">Sidebar</span>
            <span class="opacity-50">Shop list panel (disable to test transition perf)</span>
          </span>
          <input
            type="checkbox"
            class="checkbox checkbox-xs checked:checkbox-primary hover:checkbox-accent border-2 transition-colors"
            checked={sidebarEnabled}
            onchange={(e) => {
              sidebarEnabled = (e.target as HTMLInputElement).checked;
            }}
          />
        </label>
      </div>

      <!-- Performance section -->
      <div class="border-base-content/15 flex flex-col gap-2 border-t px-2 pt-2 text-xs">
        <p class="text-xs font-semibold tracking-wide uppercase opacity-60">Performance</p>
        <div class="grid grid-cols-2 gap-1 font-mono">
          <div class="opacity-70">FPS</div>
          <div class="text-right">{currentFps.toFixed(1)}</div>
          <div class="opacity-70">Avg FPS</div>
          <div class="text-right">{avgFps.toFixed(1)}</div>
        </div>

        <button
          class="btn btn-xs {benchmarkRunning ? 'btn-error' : 'btn-primary'}"
          disabled={!fpsMonitor}
          onclick={() => (benchmarkRunning ? stopBenchmark?.() : startBenchmark?.())}
        >
          {#if benchmarkRunning}
            <i class="fa-solid fa-stop"></i> Stop benchmark
          {:else}
            <i class="fa-solid fa-play"></i> Run benchmark
          {/if}
        </button>

        {#if benchmarkRunning}
          <div class="flex flex-col gap-1">
            <div class="flex justify-between opacity-70">
              <span>Running…</span>
              <span>{(benchmarkProgress * 100).toFixed(0)}%</span>
            </div>
            <progress class="progress progress-primary w-full" value={benchmarkProgress} max="1"
            ></progress>
          </div>
        {/if}

        {#if benchmarkResult}
          <div class="bg-base-100/50 grid grid-cols-2 gap-1 rounded p-2 font-mono">
            <div class="opacity-70">Duration</div>
            <div class="text-right">{(benchmarkResult.durationMs / 1000).toFixed(1)}s</div>
            <div class="opacity-70">Frames</div>
            <div class="text-right">{benchmarkResult.frameCount}</div>
            <div class="opacity-70">Avg FPS</div>
            <div class="text-right">{benchmarkResult.avgFps.toFixed(1)}</div>
            <div class="opacity-70">Min FPS</div>
            <div class="text-right">{benchmarkResult.minFps.toFixed(1)}</div>
            <div class="opacity-70">1% low</div>
            <div class="text-right">{benchmarkResult.p1LowFps.toFixed(1)}</div>
            <div class="opacity-70">Dropped</div>
            <div class="text-right">{benchmarkResult.droppedFrames}</div>
            <div class="opacity-70">Stutters</div>
            <div class="text-right">{benchmarkResult.stutters}</div>
          </div>
        {/if}
      </div>
    </div>
  {/if}
</div>

<!-- Safelist for Tailwind dynamic density colors (referenced by ShopCard) -->
<div class="hidden">
  <div class="border-green-500 bg-green-500/20 text-green-500"></div>
  <div class="border-yellow-500 bg-yellow-500/20 text-yellow-500"></div>
  <div class="border-orange-500 bg-orange-500/20 text-orange-500"></div>
  <div class="border-red-500 bg-red-500/20 text-red-500"></div>
  <div class="border-gray-500 bg-gray-500/20 text-gray-500"></div>
</div>

<style>
  /* Scoped to the globe's own map container: without the #id the offset
     (navbar avoidance) would leak into every other maplibre map, e.g. the
     location picker modal, where there is no navbar to avoid. */
  :global(#globe-map-container .maplibregl-ctrl-top-right) {
    top: 3.6rem;
    transition: opacity 0.3s ease;
  }
  :global(.landing-mode .maplibregl-ctrl-top-right) {
    opacity: 0;
    pointer-events: none;
  }

  /* Keep the attribution pill clear of the bottom HUD row (mobile sidebar
     toggle chip + dev FPS meter); expanded it is wide enough to run the
     full width of the screen and would otherwise slide in behind them.
     The HUD chips are mobile-only, so desktop keeps the default offset. */
  :global(#globe-map-container .maplibregl-ctrl-bottom-right) {
    bottom: 3.5rem;
  }
  @media (min-width: 48rem) {
    :global(#globe-map-container .maplibregl-ctrl-bottom-right) {
      bottom: 0;
    }
  }

  /* In landing mode, let one-finger touch drags scroll the page vertically
     instead of being consumed by the map canvas. Mouse drag-panning is
     unaffected (it does not rely on touch-action). */
  :global(.landing-mode .maplibregl-canvas) {
    touch-action: pan-y;
  }

  /* ── Transition phases ──
     Phase 1 (globe-exiting-landing): Fade out gradient + hero content immediately.
     Phase 2 (globe-visual-fullscreen): Show sidebar after delay.
     Phase 1 (globe-exiting-fullscreen): Fade out sidebar immediately.
     Phase 2 (globe-visual-landing): Show gradient + hero after delay. */

  /* Sidebar + pinned card + mobile toggle */
  /* Sidebar uses Svelte's transition:slide — no CSS transition needed. */
  :global(#globe-mobile-toggle),
  :global(#globe-mobile-backdrop),
  :global(#globe-pinned-card) {
    transition: opacity 0.3s ease;
  }
  :global(.globe-visual-landing #globe-mobile-toggle),
  :global(.globe-visual-landing #globe-mobile-backdrop),
  :global(.globe-visual-landing #globe-pinned-card) {
    opacity: 0;
    pointer-events: none;
  }
  :global(.globe-exiting-fullscreen #globe-mobile-toggle),
  :global(.globe-exiting-fullscreen #globe-mobile-backdrop),
  :global(.globe-exiting-fullscreen #globe-pinned-card) {
    opacity: 0;
    pointer-events: none;
  }

  /* Bottom gradient — fades out when exiting landing.
     In landing mode its opacity is also driven inline by page scroll. */
  :global(.globe-visual-fullscreen #globe-bottom-gradient) {
    opacity: 0 !important;
    transition: opacity 0.4s ease;
  }
  :global(.globe-exiting-landing #globe-bottom-gradient) {
    opacity: 0 !important;
    transition: opacity 0.4s ease;
  }

  /* Scroll floor is only meaningful in landing mode */
  :global(.globe-visual-fullscreen #globe-scroll-floor),
  :global(.globe-exiting-landing #globe-scroll-floor),
  :global(.globe-exiting-fullscreen #globe-scroll-floor) {
    display: none;
  }

  /* Dev panel position */
  :global(.globe-visual-landing #globe-dev-panel) {
    left: 0.75rem;
  }
  :global(.globe-visual-fullscreen #globe-dev-panel) {
    top: 4rem;
    right: 3rem;
    left: auto;
  }
  :global(.globe-visual-fullscreen #globe-map-container) {
    cursor: default;
  }

  /* Navbar + footer fade out when navigating globe → landing */
  :global(.globe-navbar-wrap),
  :global(.globe-footer-wrap) {
    transition: opacity 0.3s ease;
  }
  :global(html.globe-exiting-to-landing .globe-navbar-wrap),
  :global(html.globe-exiting-to-landing .globe-footer-wrap) {
    opacity: 0;
  }
</style>
