// Telegram often calls a file just "application/octet-stream"; some browsers then refuse to play it.
// The type is taken from the name instead (the same list as the server's stream.py).
const TYPES = {
    mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mkv: "video/x-matroska", mov: "video/quicktime",
    mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/ogg", flac: "audio/flac", m4a: "audio/mp4", aac: "audio/aac",
};
const UNKNOWN = ["", "application/octet-stream", "binary/octet-stream"];

export function mediaType(name, reported) {
    if (!UNKNOWN.includes(reported || "")) return reported;
    return TYPES[(name || "").split(".").pop().toLowerCase()] || "application/octet-stream";
}
