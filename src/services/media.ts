// ============================================================================
// MEDIA SERVICE - NATIVE MEDIASTORE & REAL DEVICE MEDIA ENGINE
// Queries Android MediaStore directly, handles runtime permissions, converts local
// thumbnails on disk via Capacitor, and merges persisted metadata seamlessly.
// ============================================================================

import { MediaItem, Album, MemoryCard } from '../types';
import { StorageService } from './storage';
import { NativeMediaStore, formatMediaUrl, NativeMediaItem } from './nativeMediaStore';
import { Capacitor } from '@capacitor/core';

export const MediaService = {
  // Explicit runtime permissions check and request
  async checkPermissions(): Promise<boolean> {
    try {
      const res = await NativeMediaStore.checkPermissions();
      return !!res.granted;
    } catch {
      return false;
    }
  },

  async requestPermissions(): Promise<boolean> {
    try {
      const res = await NativeMediaStore.requestPermissions();
      return !!res.granted;
    } catch {
      return false;
    }
  },

  // Retrieve all real media items from Android MediaStore in one shot.
  // Kept for callers that genuinely need the full list synchronously
  // (background silent rescans). For the app's initial cold-start load,
  // use getAllMediaStreaming below instead -- see its comment for why.
  async getAllMedia(): Promise<MediaItem[]> {
    const savedUserMetadata = StorageService.getItem<MediaItem[]>('custom_media_items', []);
    const metaMap = this._buildMetaMap(savedUserMetadata);

    let scannedItems: MediaItem[] = [];

    if (Capacitor.isNativePlatform()) {
      try {
        const { items } = await NativeMediaStore.getMedia();
        scannedItems = items.map((raw) => this.mapNativeItemToMediaItem(raw, metaMap));
      } catch (err) {
        console.warn('Native MediaStore query failed:', err);
      }
    }

    return this._mergeVaultedAndDeleted(scannedItems, savedUserMetadata);
  },

  // Progressive/paginated load: fetches and hands back the first small
  // batch of items immediately (so the grid can paint right away, the
  // same "first photos appear almost instantly, rest keeps filling in"
  // behavior Google Photos and other native gallery apps have), then
  // keeps fetching the remaining pages in the background and calls
  // onBatch again as each additional page lands. This is what the app's
  // cold-start (App.tsx's initial loadDeviceMedia call) now uses instead
  // of awaiting one single query for the entire device library, which is
  // what made opening the app feel like a fixed 2-3s blank/loading wait
  // regardless of how fast thumbnails render afterward.
  //
  // onBatch receives the full accumulated list so far each time (not just
  // the delta), so callers can just setState(items) directly.
  async getAllMediaStreaming(
    onBatch: (items: MediaItem[], isComplete: boolean) => void,
    firstBatchSize: number = 120,
    pageSize: number = 500
  ): Promise<void> {
    const savedUserMetadata = StorageService.getItem<MediaItem[]>('custom_media_items', []);
    const metaMap = this._buildMetaMap(savedUserMetadata);

    if (!Capacitor.isNativePlatform()) {
      onBatch(this._mergeVaultedAndDeleted([], savedUserMetadata), true);
      return;
    }

    let offset = 0;
    let accumulated: MediaItem[] = [];
    let total = Infinity;
    let isFirstPage = true;

    try {
      while (offset < total) {
        const limit = isFirstPage ? firstBatchSize : pageSize;
        const { items, total: reportedTotal } = await NativeMediaStore.getMedia({ offset, limit });
        if (typeof reportedTotal === 'number') total = reportedTotal;

        const mapped = items.map((raw) => this.mapNativeItemToMediaItem(raw, metaMap));
        accumulated = accumulated.concat(mapped);
        offset += items.length;
        isFirstPage = false;

        const done = items.length === 0 || offset >= total;
        onBatch(
          done ? this._mergeVaultedAndDeleted(accumulated, savedUserMetadata) : accumulated,
          done
        );
        if (items.length === 0) break; // safety: avoid an infinite loop if total was ever wrong
      }
    } catch (err) {
      console.warn('Native MediaStore streaming query failed:', err);
      onBatch(this._mergeVaultedAndDeleted(accumulated, savedUserMetadata), true);
    }
  },

  _buildMetaMap(savedUserMetadata: MediaItem[]): Map<string, Partial<MediaItem>> {
    const metaMap = new Map<string, Partial<MediaItem>>();
    savedUserMetadata.forEach((meta) => {
      if (meta && meta.id) {
        metaMap.set(meta.id, meta);
        if (meta.url) metaMap.set(meta.url, meta);
      }
    });
    return metaMap;
  },

  _mergeVaultedAndDeleted(scannedItems: MediaItem[], savedUserMetadata: MediaItem[]): MediaItem[] {
    const vaultedOrDeleted = savedUserMetadata.filter((m) => m.inVault || m.isDeleted);
    const scannedIds = new Set(scannedItems.map((i) => i.id));
    const result = scannedItems.slice();
    vaultedOrDeleted.forEach((item) => {
      if (!scannedIds.has(item.id)) {
        result.push(item);
      }
    });
    return result;
  },

  mapNativeItemToMediaItem(raw: NativeMediaItem, metaMap: Map<string, Partial<MediaItem>>): MediaItem {
    const savedMeta = metaMap.get(raw.id) || metaMap.get(raw.url) || {};

    const formattedUrl = formatMediaUrl(raw.url);
    // Deliberately NOT falling back to the full-resolution file here. A video
    // file can't render inside an <img> at all (that's why video thumbnails
    // were blank), and using the original full-size photo as a "thumbnail"
    // for every grid cell is heavy and is what made scrolling feel laggy.
    // LazyThumb (PhotoGrid) always requests a proper small thumbnail on
    // demand instead, for both photos and videos.
    const formattedThumb = formatMediaUrl(raw.thumbnailUrl);

    return {
      id: raw.id,
      mediaId: raw.mediaId,
      rawPath: raw.url,
      title: raw.title || 'Untitled',
      type: raw.type,
      url: formattedUrl,
      thumbnailUrl: formattedThumb,
      date: raw.date || new Date().toISOString().split('T')[0],
      time: raw.time || '12:00',
      sizeMb: raw.sizeMb || 1.0,
      sizeBytes: raw.sizeBytes,
      album: raw.album || (raw.type === 'video' ? 'Videos' : 'Camera'),
      mimeType: raw.mimeType || (raw.type === 'video' ? 'video/mp4' : 'image/jpeg'),
      durationSec: raw.durationSec,
      width: raw.width,
      height: raw.height,
      isFavorite: savedMeta.isFavorite ?? false,
      inVault: savedMeta.inVault ?? false,
      isDeleted: savedMeta.isDeleted ?? false,
      deletedAt: savedMeta.deletedAt,
      daysRemainingInBin: savedMeta.daysRemainingInBin,
      tags: savedMeta.tags || [],
    };
  },

  // Save lightweight media list metadata
  async saveMediaList(items: MediaItem[]): Promise<void> {
    const lightweightItems = items.map((item) => {
      // Omit heavy base64 strings if any exist
      let cleanUrl = item.url;
      let cleanThumb = item.thumbnailUrl;

      if (cleanUrl && cleanUrl.startsWith('data:image')) {
        cleanUrl = 'placeholder_data_url';
      }
      if (cleanThumb && cleanThumb.startsWith('data:image')) {
        cleanThumb = 'placeholder_data_url';
      }

      return {
        id: item.id,
        title: item.title,
        type: item.type,
        url: cleanUrl,
        thumbnailUrl: cleanThumb,
        date: item.date,
        time: item.time,
        sizeMb: item.sizeMb,
        album: item.album,
        mimeType: item.mimeType,
        durationSec: item.durationSec,
        width: item.width,
        height: item.height,
        isFavorite: item.isFavorite,
        inVault: item.inVault,
        isDeleted: item.isDeleted,
        deletedAt: item.deletedAt,
        daysRemainingInBin: item.daysRemainingInBin,
        tags: item.tags,
      };
    });

    StorageService.setItem('custom_media_items', lightweightItems);
  },

  // Get real album list grouped by actual folder buckets (Camera, Screenshots, WhatsApp, Downloads, etc.)
  async getAlbumsFromMedia(items: MediaItem[]): Promise<Album[]> {
    const albumMap = new Map<string, { count: number; coverUrl: string; items: MediaItem[] }>();

    const validItems = items.filter((item) => !item.inVault && !item.isDeleted);

    validItems.forEach((item) => {
      const folderName = item.album || (item.type === 'video' ? 'Videos' : 'Camera');

      if (!albumMap.has(folderName)) {
        albumMap.set(folderName, {
          count: 1,
          coverUrl: item.thumbnailUrl || item.url,
          items: [item],
        });
      } else {
        const current = albumMap.get(folderName)!;
        current.count++;
        current.items.push(item);
      }
    });

    const resultAlbums: Album[] = [];

    albumMap.forEach((data, folderName) => {
      let systemType: Album['systemType'] = 'custom';
      const lower = folderName.toLowerCase();

      if (lower.includes('camera')) systemType = 'camera';
      else if (lower.includes('screenshot')) systemType = 'screenshots';
      else if (lower.includes('download')) systemType = 'downloads';
      else if (lower.includes('whatsapp')) systemType = 'whatsapp';
      else if (lower.includes('video')) systemType = 'videos';

      resultAlbums.push({
        id: `alb-${folderName.toLowerCase().replace(/[^a-z0-9]/g, '-')}`,
        name: folderName,
        coverUrl: data.coverUrl,
        count: data.count,
        systemType,
      });
    });

    // Add Favorites album if items are favorited
    const favCount = validItems.filter((i) => i.isFavorite).length;
    if (favCount > 0) {
      const favCover = validItems.find((i) => i.isFavorite)?.thumbnailUrl || '';
      resultAlbums.unshift({
        id: 'alb-favorites',
        name: 'Favorites ❤️',
        coverUrl: favCover,
        count: favCount,
        systemType: 'favorites',
      });
    }

    return resultAlbums;
  },

  // Generate Memories dynamically from real device media
  generateDateBasedMemories(items: MediaItem[]): MemoryCard[] {
    const validItems = items.filter((m) => !m.inVault && !m.isDeleted);
    if (validItems.length === 0) return [];

    const memories: MemoryCard[] = [];

    // Group items by dates or photos
    const photos = validItems.filter((i) => i.type === 'photo');

    if (photos.length > 0) {
      memories.push({
        id: 'mem-today-1',
        title: 'Recent Memories',
        subtitle: 'Captured on your device',
        timeframe: 'on_this_day',
        dateString: photos[0].date || 'Recent',
        coverMediaId: photos[0].id,
        mediaIds: photos.slice(0, 6).map((p) => p.id),
        storyText: 'Your latest captured moments stored on your device.',
        mood: 'serene',
      });
    }

    if (validItems.length >= 4) {
      memories.push({
        id: 'mem-today-2',
        title: 'Gallery Highlights',
        subtitle: 'Your photo & video collection',
        timeframe: '1_year',
        dateString: 'Highlights',
        coverMediaId: validItems[1]?.id || validItems[0].id,
        mediaIds: validItems.slice(1, 7).map((i) => i.id),
        storyText: 'A glance at your photo collection.',
        mood: 'nostalgic',
      });
    }

    return memories;
  },

  // Convert HTML5 File objects to real device MediaItems
  createMediaItemsFromFiles(files: FileList | File[]): MediaItem[] {
    const fileArray = Array.from(files);
    return fileArray.map((file, idx) => {
      const isVideo = file.type.startsWith('video/');
      const objectUrl = URL.createObjectURL(file);

      let folder = isVideo ? 'Movies' : 'Pictures';
      if (file.webkitRelativePath) {
        const parts = file.webkitRelativePath.split('/');
        if (parts.length > 1) {
          folder = parts[parts.length - 2];
        }
      }

      const dateStr = file.lastModified
        ? new Date(file.lastModified).toISOString().split('T')[0]
        : new Date().toISOString().split('T')[0];

      return {
        id: `dev-file-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 6)}`,
        title: file.name.replace(/\.[^/.]+$/, ''),
        type: isVideo ? 'video' : 'photo',
        url: objectUrl,
        thumbnailUrl: objectUrl,
        date: dateStr,
        time: new Date(file.lastModified || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        sizeMb: Number((file.size / (1024 * 1024)).toFixed(2)),
        album: folder,
        mimeType: file.type || (isVideo ? 'video/mp4' : 'image/jpeg'),
        isFavorite: false,
        inVault: false,
        isDeleted: false,
        tags: [folder, isVideo ? 'video' : 'photo'],
      };
    });
  },

  // Basic search
  basicSearch(items: MediaItem[], query: string, type: 'all' | 'photo' | 'video'): MediaItem[] {
    const q = query.toLowerCase().trim();
    return items.filter((item) => {
      if (type !== 'all' && item.type !== type) return false;
      if (!q) return true;

      const matchName = item.title.toLowerCase().includes(q);
      const matchDate = item.date.toLowerCase().includes(q);
      const matchAlbum = (item.album || '').toLowerCase().includes(q);
      const matchTag = (item.tags || []).some((t) => t.toLowerCase().includes(q));

      return matchName || matchDate || matchAlbum || matchTag;
    });
  },

  // Lazily generate/fetch a single item's thumbnail on demand (called as each
  // grid cell scrolls into view, rather than for the whole library up front --
  // this is what keeps scanning fast and scrolling smooth).
  //
  // Requests are run through a small concurrency-limited queue instead of
  // firing immediately: a fast fling can bring 20-30 tiles into the 400px
  // preload margin within one frame, and firing that many native-bridge
  // calls at once was flooding the JS thread and stalling the scroll itself.
  // Capping it keeps the bridge busy but never overwhelmed; the cache above
  // still means each item is only ever actually requested once.
  //
  // Every request also gets a couple of quick retries and a hard timeout.
  // Previously a single failed/hung native call left that tile stuck on its
  // loading placeholder forever with no way to recover -- this is what made
  // the whole grid appear permanently "loading" if the native side hiccuped
  // even once. Now a failure is a real, catchable rejection so the UI (see
  // LazyThumb) can show a proper failed state instead of spinning forever.
  _thumbCache: new Map<number, string>(),
  _thumbQueue: [] as Array<() => void>,
  _activeThumbRequests: 0,
  _maxConcurrentThumbs: 6,
  _thumbTimeoutMs: 8000,
  _thumbRetries: 2,
  _runNextThumbTask() {
    if (this._activeThumbRequests >= this._maxConcurrentThumbs) return;
    const next = this._thumbQueue.shift();
    if (next) {
      this._activeThumbRequests++;
      next();
    }
  },
  async _requestThumbnailOnce(mediaId: number, isVideo: boolean): Promise<string> {
    const call = NativeMediaStore.getThumbnail({ mediaId, isVideo });
    const timeout = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('thumbnail request timed out')), this._thumbTimeoutMs);
    });
    const { path } = await Promise.race([call, timeout]);
    if (!path) throw new Error('empty thumbnail path');
    return formatMediaUrl(path);
  },
  async getThumbnail(mediaId: number, isVideo: boolean): Promise<string> {
    const cacheKey = isVideo ? -mediaId : mediaId; // separate photo/video id spaces
    const cached = this._thumbCache.get(cacheKey);
    if (cached) return cached;

    if (!Capacitor.isNativePlatform()) return '';

    return new Promise<string>((resolve, reject) => {
      this._thumbQueue.push(async () => {
        try {
          let lastErr: unknown = null;
          for (let attempt = 0; attempt <= this._thumbRetries; attempt++) {
            try {
              const url = await this._requestThumbnailOnce(mediaId, isVideo);
              this._thumbCache.set(cacheKey, url);
              resolve(url);
              return;
            } catch (err) {
              lastErr = err;
            }
          }
          reject(lastErr instanceof Error ? lastErr : new Error('thumbnail failed'));
        } finally {
          this._activeThumbRequests--;
          this._runNextThumbTask();
        }
      });
      this._runNextThumbTask();
    });
  },

  // Plays a video through Android's native fullscreen player instead of
  // the WebView's <video> tag. Capacitor's local-file video playback has a
  // documented, unreliable Range-request bug on Android (works for images,
  // fails intermittently or outright for video) -- this routes playback
  // through the platform's real MediaPlayer instead, the same path a fully
  // native gallery app uses. Returns false if not on a native platform or
  // the item has no mediaId, so callers can fall back to the in-app modal
  // (used only for the browser/AI-Studio preview, never on-device).
  async playVideoNative(item: MediaItem): Promise<boolean> {
    if (!Capacitor.isNativePlatform() || item.mediaId == null) return false;
    try {
      const res = await NativeMediaStore.playVideo({ mediaId: item.mediaId, title: item.title });
      return !!res.success;
    } catch (err) {
      console.warn('Neo Gallery: native video playback failed', err);
      return false;
    }
  },

  // Actually deletes items from the device's real storage (not just from the
  // app's own database). Returns the ids that were successfully deleted so
  // the caller can remove them from app state too.
  async deleteFromDevice(items: MediaItem[]): Promise<{ success: boolean; deletedIds: string[] }> {
    if (!Capacitor.isNativePlatform()) {
      return { success: false, deletedIds: [] };
    }
    const targets = items.filter((i) => i.mediaId != null);
    if (targets.length === 0) return { success: false, deletedIds: [] };

    try {
      const res = await NativeMediaStore.deleteMedia({
        items: targets.map((i) => ({ mediaId: i.mediaId as number, isVideo: i.type === 'video' })),
      });
      if (res.success) {
        return { success: true, deletedIds: targets.map((i) => i.id) };
      }
      return { success: false, deletedIds: [] };
    } catch (err) {
      console.error('Neo Gallery: deleteFromDevice failed', err);
      return { success: false, deletedIds: [] };
    }
  },

  // Real exact-duplicate detection: first groups items by exact byte size
  // (a free, instant pre-filter -- files with different sizes can't be
  // identical), then only computes an actual SHA-256 content hash for items
  // inside a size-matching group to confirm they're truly the same file.
  // This keeps it fast (hashing usually only runs on a small subset) while
  // still being a real, not-guessed, duplicate check.
  async scanForDuplicates(
    items: MediaItem[],
    onProgress?: (done: number, total: number) => void
  ): Promise<MediaItem[]> {
    if (!Capacitor.isNativePlatform()) return items;

    const bySize = new Map<number, MediaItem[]>();
    items
      .filter((i) => !i.isDeleted && !i.inVault && i.sizeBytes && i.rawPath)
      .forEach((item) => {
        const key = item.sizeBytes as number;
        const group = bySize.get(key) || [];
        group.push(item);
        bySize.set(key, group);
      });

    const candidateGroups = Array.from(bySize.values()).filter((g) => g.length > 1);
    const totalToHash = candidateGroups.reduce((sum, g) => sum + g.length, 0);
    let hashed = 0;

    const duplicateIds = new Set<string>();
    const groupIdByItemId = new Map<string, string>();

    for (const group of candidateGroups) {
      const byHash = new Map<string, MediaItem[]>();
      for (const item of group) {
        try {
          const { hash } = await NativeMediaStore.computeFileHash({ path: item.rawPath as string });
          hashed++;
          onProgress?.(hashed, totalToHash);
          if (!hash) continue;
          const hashGroup = byHash.get(hash) || [];
          hashGroup.push(item);
          byHash.set(hash, hashGroup);
        } catch {
          hashed++;
          onProgress?.(hashed, totalToHash);
        }
      }
      byHash.forEach((matchedItems, hash) => {
        if (matchedItems.length > 1) {
          matchedItems.forEach((item) => {
            duplicateIds.add(item.id);
            groupIdByItemId.set(item.id, `dup-${hash.slice(0, 12)}`);
          });
        }
      });
    }

    return items.map((item) =>
      duplicateIds.has(item.id)
        ? { ...item, isDuplicate: true, duplicateGroupId: groupIdByItemId.get(item.id) }
        : { ...item, isDuplicate: false, duplicateGroupId: undefined }
    );
  },
};
