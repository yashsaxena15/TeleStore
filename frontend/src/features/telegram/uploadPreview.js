// The small picture Telegram keeps with a photo or video sent as a file. Made here, so the server
// doesn't have to fetch the whole file to make one.
const EDGE = 320; // Telegram's largest
const PATIENCE = 8000;
const BIGGEST_PHOTO = 60 * 1024 * 1024; // decoding more could run a phone out of memory
const PHOTO = /\.(jpe?g|png|gif|webp|bmp|avif|heic)$/i;
const VIDEO = /\.(mp4|m4v|webm|mov|mkv)$/i;

async function toJpeg(source, width, height) {
    if (!width || !height) return null;
    const scale = Math.min(1, EDGE / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const paint = canvas.getContext("2d");
    paint.fillStyle = "#fff"; // behind a see-through PNG
    paint.fillRect(0, 0, canvas.width, canvas.height);
    paint.imageSmoothingQuality = "high";
    paint.drawImage(source, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => { canvas.toBlob(resolve, "image/jpeg", 0.8); });
    return blob && blob.size < 200 * 1024 ? new Uint8Array(await blob.arrayBuffer()) : null;
}

async function ofPhoto(file) {
    const image = await createImageBitmap(file);
    try {
        return await toJpeg(image, image.width, image.height);
    }
    finally {
        image.close();
    }
}

async function ofVideo(file, gaveUp) {
    const video = document.createElement("video");
    const url = URL.createObjectURL(file);
    const reached = (name) => new Promise((resolve, reject) => {
        video.addEventListener(name, resolve, { once: true });
        video.addEventListener("error", () => reject(new Error("This browser can't play it")), { once: true });
        gaveUp.addEventListener("abort", () => reject(gaveUp.reason), { once: true });
    });
    try {
        Object.assign(video, { muted: true, playsInline: true, preload: "auto" });
        const loaded = reached("loadeddata");
        video.src = url;
        await loaded;
        const shown = reached("seeked");
        video.currentTime = Math.min(1, (video.duration || 0) / 2); // the very first frame is often black
        await shown;
        return await toJpeg(video, video.videoWidth, video.videoHeight);
    }
    finally {
        video.removeAttribute("src");
        video.load();
        URL.revokeObjectURL(url);
    }
}

/** JPEG bytes, or null when this browser can't make one (the server then makes a preview when needed). */
export async function makePreview(file) {
    const work = PHOTO.test(file.name) && file.size <= BIGGEST_PHOTO ? ofPhoto : VIDEO.test(file.name) ? ofVideo : null;
    if (!work) return null;
    const abort = new AbortController();
    let timer;
    try {
        return await Promise.race([work(file, abort.signal), new Promise((resolve) => { timer = setTimeout(resolve, PATIENCE, null); })]);
    }
    catch {
        return null;
    }
    finally {
        clearTimeout(timer);
        abort.abort(new Error("Took too long"));
    }
}
