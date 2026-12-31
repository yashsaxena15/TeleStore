import { describe, expect, it } from "vitest";
import { playable } from "./blockReader";
import { findOrder } from "./mp4Order";
import { BLOCK } from "./telegramRanges";

const u32 = (...values) => values.flatMap((v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
const u64 = (v) => u32(Math.floor(v / 2 ** 32), v % 2 ** 32);
const box = (type, ...bodies) => { const body = bodies.flat(); return [...u32(body.length + 8), ...[...type].map((c) => c.charCodeAt(0)), ...body]; };

// Two tracks, one chunk of two samples a second. `place(track, second)` orders the chunks in the file.
const SECONDS = 24;
const SIZE = { picture: 600_000, sound: 5_000 };
function movie({ place, wide = false, extra = [], self = 1, indexLast = false }) {
    const chunks = ["picture", "sound"].flatMap((track, t) => Array.from({ length: SECONDS }, (_, second) => ({ track, t, second, fill: t * 100 + second + 1 })));
    const stored = [...chunks].sort((a, b) => place(a.track, a.second) - place(b.track, b.second));
    const build = (first) => {
        let at = first;
        for (const chunk of stored) { chunk.at = at; at += SIZE[chunk.track]; }
        const trak = (track) => {
            const places = chunks.filter((c) => c.track === track).map((c) => c.at);
            return box("trak", box("mdia", box("mdhd", u32(0, 0, 0, 1000, SECONDS * 1000, 0)), box("minf",
                box("dinf", box("dref", u32(0, 1), box("url ", u32(self)))),
                box("stbl", box("stts", u32(0, 1, SECONDS * 2, 500)), box("stsc", u32(0, 1, 1, 2, 1)), box("stsz", u32(0, SIZE[track] / 2, SECONDS * 2)),
                    wide ? box("co64", u32(0, places.length), places.flatMap(u64)) : box("stco", u32(0, places.length), places.flatMap((p) => u32(p))), ...extra))));
        };
        return box("moov", trak("picture"), trak("sound"));
    };
    const type = box("ftyp", u32(0, 0));
    const index = build(0).length;
    const moov = build(type.length + (indexLast ? 0 : index) + 8);
    const samples = SECONDS * (SIZE.picture + SIZE.sound);
    const file = new Uint8Array(type.length + index + 8 + samples);
    const header = [...u32(samples + 8), ...[..."mdat"].map((c) => c.charCodeAt(0))];
    file.set(indexLast ? [...type, ...header] : [...type, ...moov, ...header]);
    if (indexLast) file.set(moov, file.length - index);
    for (const c of chunks) file.fill(c.fill, c.at, c.at + SIZE[c.track]);
    return { file, chunks, moov };
}
const far = (track, second) => second * 2 + (track === "sound" ? 24.5 : 0); // the sound lies next to the picture 12 s later
const near = (track, second) => second * 2 + (track === "sound" ? 0.5 : 0);
const reader = (file) => async (start, end) => file.slice(start, end + 1);
const stored = (file, cut = 1_000_001) => {
    const parts = [{ start: 0, size: cut }, { start: cut, size: file.length - cut }];
    const asked = [];
    return {
        asked, id: `t${Math.random()}`, name: "a.mp4", size: file.length, parts,
        fetchBlock: async ({ part, offset }) => {
            asked.push(`${part} ${offset}`);
            const from = parts[part].start + offset;
            return file.slice(from, Math.min(from + BLOCK, parts[part].start + parts[part].size));
        },
    };
};
const all = async (pieces) => { const got = []; for await (const p of pieces) got.push(Buffer.from(p)); return new Uint8Array(Buffer.concat(got)); };

describe("videos whose sound lies far from the picture", () => {
    it("leaves a well stored file alone", async () => {
        const { file } = movie({ place: near });
        expect(await findOrder(reader(file), file.length)).toBe(null);
        const view = await playable(stored(file));
        expect(view).toMatchObject({ ordered: false, size: file.length });
        expect(Buffer.from(await all(view.read(0, file.length - 1))).equals(Buffer.from(file))).toBe(true);
    });
    for (const [what, options] of [["32-bit places", {}], ["64-bit places", { wide: true }], ["the index at the end", { indexLast: true }]]) {
        it(`gives them in playing order, every sample where the new index says (${what})`, async () => {
            const { file } = movie({ place: far, ...options });
            const source = stored(file);
            const view = await playable(source);
            expect(view.ordered).toBe(true);
            const got = await all(view.read(0, view.size - 1));
            expect(got.length).toBe(view.size);
            // Reading it as a player would: the new file is in order now, so there's nothing left to do
            expect(await findOrder(reader(got), got.length)).toBe(null);
            const { starts, sizes } = await source.order;
            expect(starts.length).toBe(SECONDS * 2);
            for (let i = 0; i < starts.length; i++) {
                const second = i >> 1;
                const fill = (i % 2 ? 100 : 0) + second + 1;
                expect(got.subarray(starts[i], starts[i] + sizes[i]).every((b) => b === fill)).toBe(true);
            }
            expect(new Set(source.asked).size).toBe(source.asked.length); // nothing asked for twice
        });
    }
    it("answers any range as part of the same file", async () => {
        const { file } = movie({ place: far });
        const view = await playable(stored(file));
        const whole = await all(view.read(0, view.size - 1));
        for (const [start, end] of [[0, 0], [3, 700], [500, 900_000], [2_345_678, 2_345_678], [5_000_000, 9_999_999], [view.size - 5, view.size - 1]])
            expect(Buffer.from(await all(view.read(start, end))).equals(Buffer.from(whole.subarray(start, end + 1)))).toBe(true);
    });
    it("doesn't touch what it can't move safely", async () => {
        const order = (options) => { const { file } = movie({ place: far, ...options }); return findOrder(reader(file), file.length); };
        expect(await order({})).not.toBe(null);
        expect(await order({ extra: [box("saio", u32(0, 1, 5))] })).toBe(null); // encrypted
        expect(await order({ self: 0 })).toBe(null); // samples in another file
        const { file } = movie({ place: far });
        expect(await findOrder(reader(file), file.length - 700_000)).toBe(null); // cut short
        expect(await findOrder(reader(new Uint8Array(5000)), 5000)).toBe(null); // not an MP4
        const moov = file.indexOf("s".charCodeAt(0), 200);
        const broken = file.slice();
        broken.fill(255, moov, moov + 60);
        await expect(playable(stored(broken))).resolves.toMatchObject({ ordered: false });
    });
    it("tells a failed read apart from a file it can't reorder", async () => {
        const { file } = movie({ place: far });
        const source = stored(file);
        const works = source.fetchBlock;
        source.fetchBlock = async () => { throw new Error("offline"); };
        await expect(playable(source)).rejects.toThrow("offline");
        source.fetchBlock = works;
        expect((await playable(source)).ordered).toBe(true);
    });
});
