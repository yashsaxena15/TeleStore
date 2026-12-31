import { downloadFile } from '@/lib/utils';
import logger from '@/lib/logger';
import { isInChannel } from '@/features/telegram/mediaSource';
import { askDownloadSource, chooseDownloadSource } from '@/features/telegram/downloadSource';
import { saveToDisk } from '@/features/telegram/telegramStream';
import { smoothSpeed } from './speed';
export class DownloadManager {
    downloads = new Map();
    queue = [];
    activeDownloads = new Set();
    maxConcurrentDownloads = 3;
    controls = new Map(); // downloads straight from Telegram: { pause, resume } while they run
    listeners = [];
    constructor() {
        // Load any persisted downloads
        this.loadFromStorage();
    }
    // Subscribe to download updates
    subscribe(listener) {
        this.listeners.push(listener);
        // Send initial state
        listener(this.getDownloads());
        return () => {
            this.listeners = this.listeners.filter(l => l !== listener);
        };
    }
    // Notify all subscribers of changes
    notifyListeners() {
        const downloads = this.getDownloads();
        this.listeners.forEach(listener => listener(downloads));
        // Persist to storage
        this.saveToStorage();
    }
    // Add a download to the queue. `item` is the file it's for: the person's own files come straight
    // from Telegram, the rest (and files without one, like folder ZIPs) from `url` on the server.
    addDownload(url, filename, item) {
        const id = this.generateId();
        const download = {
            id,
            url,
            filename,
            status: 'queued',
            progress: 0
        };
        // Not the copy saved offline: that one is already on this device
        if (isInChannel(item) && !url.startsWith('blob:'))
            download.item = { id: item.id, name: filename, file_path: item.file_path };
        this.downloads.set(id, download);
        this.queue.push(id);
        this.processQueue();
        this.notifyListeners();
        logger.info('[DownloadManager] Added download to queue', { id, url, filename });
        return id;
    }
    // Pause a download
    pauseDownload(id) {
        const download = this.downloads.get(id);
        if (!download)
            return;
        if (download.status === 'downloading') {
            download.status = 'paused';
            download.speed = 0;
            download.eta = undefined;
            const controls = this.controls.get(id);
            if (controls)
                controls.pause();
            else if (download.cancellationToken) {
                download.cancellationToken.abort();
            }
            this.activeDownloads.delete(id);
            logger.info('[DownloadManager] Paused download', { id });
        }
        else if (download.status === 'queued') {
            this.queue = this.queue.filter(itemId => itemId !== id);
            download.status = 'paused';
        }
        this.notifyListeners();
        this.processQueue();
    }
    // Resume a paused download
    resumeDownload(id) {
        const download = this.downloads.get(id);
        if (!download || download.status !== 'paused')
            return;
        const controls = this.controls.get(id);
        if (controls) {
            // Goes on where it stopped
            download.status = 'downloading';
            this.activeDownloads.add(id);
            controls.resume();
            this.notifyListeners();
            return;
        }
        download.status = 'queued';
        download.error = undefined;
        if (!this.queue.includes(id)) {
            this.queue.push(id);
        }
        logger.info('[DownloadManager] Resumed download', { id });
        this.notifyListeners();
        this.processQueue();
    }
    // Cancel a download
    cancelDownload(id) {
        const download = this.downloads.get(id);
        if (!download)
            return;
        if (download.status === 'downloading' || download.status === 'paused') {
            // Trigger cancellation if we have a cancellationToken
            if (download.cancellationToken) {
                download.cancellationToken.abort();
            }
            // Mark as cancelled
            download.status = 'cancelled';
            download.endTime = new Date();
            this.activeDownloads.delete(id);
        }
        else if (download.status === 'queued') {
            // Remove from queue
            this.queue = this.queue.filter(itemId => itemId !== id);
            download.status = 'cancelled';
            download.endTime = new Date();
        }
        this.notifyListeners();
        this.processQueue();
        logger.info('[DownloadManager] Cancelled download', { id });
    }
    // Bulk controls
    pauseAll() {
        this.downloads.forEach(d => {
            if (d.status === 'downloading' || d.status === 'queued') {
                this.pauseDownload(d.id);
            }
        });
    }
    resumeAll() {
        this.downloads.forEach(d => {
            if (d.status === 'paused') {
                this.resumeDownload(d.id);
            }
        });
    }
    cancelAll() {
        this.downloads.forEach(d => {
            if (d.status === 'downloading' || d.status === 'queued' || d.status === 'paused') {
                this.cancelDownload(d.id);
            }
        });
    }
    // Process the download queue
    async processQueue() {
        // Don't start more downloads than the limit
        while (this.queue.length > 0 && this.activeDownloads.size < this.maxConcurrentDownloads) {
            const id = this.queue.shift();
            if (!id)
                continue;
            const download = this.downloads.get(id);
            if (!download || download.status !== 'queued')
                continue;
            this.activeDownloads.add(id);
            download.status = 'downloading';
            download.startTime = new Date();
            this.notifyListeners();
            // Start the download
            this.executeDownload(id);
        }
    }
    /** Saves a download straight from Telegram. Returns true when it's done (or was stopped), false
     *  when it's to come from the server. */
    async downloadFromTelegram(download) {
        const { id, item, cancellationToken: { signal } } = download;
        const asking = (on) => {
            download.asking = on || undefined;
            this.notifyListeners();
        };
        const serverForWaiting = () => {
            // Said once for everything that's still waiting
            this.downloads.forEach((other) => {
                if (other === download || other.status === 'queued') other.server = true;
            });
        };
        const stop = () => {
            if (download.status === 'downloading') download.status = 'paused'; // resuming asks again
            return true;
        };
        for (;;) {
            const source = await chooseDownloadSource(item, { onAsk: asking });
            if (signal.aborted) return true;
            if (!source) return stop();
            if (source.chosen) serverForWaiting();
            download.direct = source.from === 'telegram';
            if (!download.direct) return false;
            let shownAt = Date.now();
            let shownBytes = 0;
            Object.assign(download, { progress: 0, downloaded: 0 });
            this.notifyListeners();
            try {
                await saveToDisk(item.id, {
                    signal,
                    onControls: (controls) => this.controls.set(id, controls),
                    onProgress: (done, total) => {
                        download.size = total;
                        const seconds = (Date.now() - shownAt) / 1000;
                        if (seconds < 0.5 || download.status !== 'downloading') return;
                        download.speed = smoothSpeed(download.speed, (done - shownBytes) / seconds, seconds);
                        shownAt = Date.now();
                        shownBytes = done;
                        Object.assign(download, {
                            downloaded: done, progress: Math.floor((done / total) * 100),
                            eta: download.speed > 0 ? (total - done) / download.speed : undefined,
                        });
                        this.notifyListeners();
                    },
                });
                Object.assign(download, { status: 'completed', progress: 100, downloaded: download.size, endTime: new Date() });
                return true;
            }
            catch (error) {
                if (signal.aborted) return true; // paused or cancelled, and maybe already started again
                if (error?.name === 'AbortError') throw error; // stopped in the browser's own downloads
                this.controls.delete(id);
                asking(true);
                const answer = await askDownloadSource({ name: item.name, error: error?.message || String(error) });
                asking(false);
                if (signal.aborted) return true;
                if (!answer) return stop();
                if (answer === 'server') {
                    serverForWaiting();
                    download.direct = false;
                    return false;
                }
            }
            finally {
                this.controls.delete(id);
            }
        }
    }
    // Execute a download
    async executeDownload(id) {
        const download = this.downloads.get(id);
        if (!download)
            return;
        try {
            logger.info('[DownloadManager] Starting download', { id, url: download.url });
            // Initialize speed tracking fields
            download.lastUpdate = new Date();
            download.lastDownloaded = 0;
            download.speed = 0;
            download.eta = undefined;
            // Create cancellation token for this download
            const cancellationToken = new AbortController();
            download.cancellationToken = cancellationToken;
            if (download.item && !download.server && await this.downloadFromTelegram(download)) {
                logger.info('[DownloadManager] Straight from Telegram: ended', { id, status: download.status });
                return;
            }
            if (download.item) download.direct = false;
            // Download with progress tracking
            const filePath = await downloadFile(download.url, download.filename, (progress, details) => {
                // Check if download was cancelled
                if (cancellationToken.signal.aborted) {
                    return;
                }
                // Update progress
                download.progress = progress;
                // Update speed and ETA from detailed information if available
                if (details) {
                    if (details.speed !== undefined) {
                        download.speed = details.speed;
                    }
                    if (details.eta !== undefined) {
                        download.eta = details.eta;
                    }
                    if (details.total !== undefined) {
                        download.size = details.total;
                    }
                    if (details.downloaded !== undefined) {
                        download.downloaded = details.downloaded;
                    }
                }
                else {
                    // Fallback to calculating speed and ETA if no detailed information provided
                    const now = new Date();
                    const timeElapsed = (now.getTime() - (download.lastUpdate?.getTime() || now.getTime())) / 1000; // seconds
                    const bytesDownloaded = (progress / 100) * (download.size || 0);
                    const bytesSinceLastUpdate = bytesDownloaded - (download.lastDownloaded || 0);
                    // Calculate speed (bytes per second)
                    if (timeElapsed > 0) {
                        // Averaged over about 5 seconds, like uploads and the app
                        download.speed = smoothSpeed(download.speed, bytesSinceLastUpdate / timeElapsed, timeElapsed);
                        // Calculate ETA (seconds remaining) if we know the total size
                        if (download.size && download.speed > 0) {
                            const bytesRemaining = download.size - bytesDownloaded;
                            download.eta = bytesRemaining / download.speed;
                        }
                    }
                    // Update tracking fields
                    download.lastUpdate = now;
                    download.lastDownloaded = bytesDownloaded;
                }
                this.notifyListeners();
            }, 3, cancellationToken);
            // Check if download was cancelled or paused
            if (cancellationToken.signal.aborted) {
                if (download.status === 'paused') {
                    return;
                }
                download.status = 'cancelled';
                download.endTime = new Date();
                logger.info('[DownloadManager] Download cancelled before completion', { id });
                return;
            }
            // Update status
            download.status = 'completed';
            download.progress = 100;
            download.endTime = new Date();
            if (filePath && typeof filePath === 'object' && filePath.handedToBrowser) {
                // A big file: the browser saves it (and shows its progress) in its own downloads
                download.handedToBrowser = true;
                download.size = filePath.size;
                logger.info('[DownloadManager] Handed to the browser download manager', { id, size: filePath.size });
                return;
            }
            // Store file path/blob URL for opening later
            if (filePath && typeof filePath === 'string') {
                download.filePath = filePath;
                console.log('Stored filePath for download:', { id, filePath, download });
            }
            else {
                console.log('No filePath to store for download:', { id, filePath });
            }
            logger.info('[DownloadManager] Download completed', { id });
        }
        catch (error) {
            if (download.status === 'paused') {
                return;
            }
            // Check if this is a cancellation error
            if (error instanceof Error && error.name === 'AbortError') {
                if (download.status === 'paused')
                    return;
                download.status = 'cancelled';
                download.endTime = new Date();
                logger.info('[DownloadManager] Download cancelled', { id });
                return;
            }
            logger.error('[DownloadManager] Download failed', { id, error });
            download.status = 'failed';
            download.error = error instanceof Error ? error.message : String(error);
            download.endTime = new Date();
        }
        finally {
            this.activeDownloads.delete(id);
            this.notifyListeners();
            this.processQueue();
        }
    }
    // Get all downloads
    getDownloads() {
        return Array.from(this.downloads.values());
    }
    // Get downloads from today
    getTodayDownloads(limit) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const todayDownloads = Array.from(this.downloads.values()).filter(download => {
            // Include active downloads (those without endTime)
            if (!download.endTime) {
                // For active downloads, check if they were started today
                if (download.startTime) {
                    const startDate = new Date(download.startTime);
                    startDate.setHours(0, 0, 0, 0);
                    return startDate.getTime() === today.getTime();
                }
                // If no startTime either, include them for now
                return true;
            }
            // For completed downloads, check if they ended today
            const downloadDate = new Date(download.endTime);
            downloadDate.setHours(0, 0, 0, 0);
            return downloadDate.getTime() === today.getTime();
        });
        // Sort by endTime descending (most recent first), with active downloads at the top
        todayDownloads.sort((a, b) => {
            // Active downloads (no endTime) should be at the top
            if (!a.endTime && b.endTime)
                return -1;
            if (a.endTime && !b.endTime)
                return 1;
            if (!a.endTime && !b.endTime) {
                // Both active, sort by startTime
                if (!a.startTime || !b.startTime)
                    return 0;
                return b.startTime.getTime() - a.startTime.getTime();
            }
            // Both completed, sort by endTime
            if (!a.endTime || !b.endTime)
                return 0;
            return b.endTime.getTime() - a.endTime.getTime();
        });
        // Apply limit if specified
        if (limit !== undefined) {
            return todayDownloads.slice(0, limit);
        }
        return todayDownloads;
    }
    // Get a specific download by ID
    getDownloadById(id) {
        return this.downloads.get(id);
    }
    // Get active downloads
    getActiveDownloads() {
        return Array.from(this.activeDownloads).map(id => this.downloads.get(id)).filter(Boolean);
    }
    // Clear completed downloads
    clearCompleted() {
        const idsToDelete = [];
        this.downloads.forEach((download, id) => {
            if (download.status === 'completed' || download.status === 'failed' || download.status === 'cancelled') {
                idsToDelete.push(id);
            }
        });
        idsToDelete.forEach(id => {
            this.downloads.delete(id);
        });
        this.notifyListeners();
        logger.info('[DownloadManager] Cleared completed downloads', { count: idsToDelete.length });
    }
    // Generate a unique ID
    generateId() {
        return Date.now().toString(36) + Math.random().toString(36).substr(2);
    }
    // Save downloads to localStorage
    saveToStorage() {
        try {
            const downloads = this.getDownloads();
            localStorage.setItem('downloadManager_downloads', JSON.stringify(downloads));
        }
        catch (error) {
            logger.error('[DownloadManager] Failed to save downloads to storage', error);
        }
    }
    // Load downloads from localStorage
    loadFromStorage() {
        try {
            const saved = localStorage.getItem('downloadManager_downloads');
            if (saved) {
                const downloads = JSON.parse(saved);
                downloads.forEach(download => {
                    // Convert date strings back to Date objects
                    if (download.startTime)
                        download.startTime = new Date(download.startTime);
                    if (download.endTime)
                        download.endTime = new Date(download.endTime);
                    // filePath is preserved as-is (string)
                    this.downloads.set(download.id, download);
                    delete download.asking;
                    // Re-queue incomplete downloads
                    if (download.status === 'queued' || download.status === 'downloading') {
                        download.status = 'queued'; // Reset in-progress downloads to queued
                        this.queue.push(download.id);
                    }
                });
                logger.info('[DownloadManager] Loaded downloads from storage', { count: downloads.length });
            }
        }
        catch (error) {
            logger.error('[DownloadManager] Failed to load downloads from storage', error);
        }
    }
}
// Export a singleton instance
export const downloadManager = new DownloadManager();
