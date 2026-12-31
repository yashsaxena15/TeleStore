// /telegram-trial: tries the direct Telegram connection by hand (sign-in, one upload, one download,
// one video) before the rest of the site uses it. Not linked from anywhere.
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FlaskConical } from "lucide-react";
import { AuthWrapper } from "@/features/auth/AuthWrapper";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SettingsPanel } from "@/features/settings/SettingsUi";
import { api } from "@/lib/api";
import { formatBytes } from "@/lib/utils";
import { friendly } from "./telegramClient";
import { readRange } from "./blockReader";
import { openFile, serveTelegram, uploadFile } from "./telegramFiles";
import { canStream, saveToDisk, streamUrl } from "./telegramStream";
import { TelegramPanel, useTelegram } from "./TelegramPanel";

const speed = (bytes, ms) => `${formatBytes(bytes)} in ${(ms / 1000).toFixed(1)} s (${formatBytes(bytes / Math.max(ms / 1000, 0.001))}/s)`;

const Tests = () => {
    const [folder, setFolder] = useState("/Home");
    const [path, setPath] = useState("/Home");
    const [status, setStatus] = useState("");
    const [playing, setPlaying] = useState(null);
    const [job, setJob] = useState(null); // the running test's AbortController
    const picker = useRef(null);
    const { data, error, refetch } = useQuery({ queryKey: ["telegram-trial", path], queryFn: () => api.fetchWholeFolder(path) });
    const files = (data?.files ?? []).filter((f) => f.file_type !== "folder");

    const run = async (work) => {
        const abort = new AbortController();
        setJob(abort);
        try {
            await work(abort.signal, performance.now());
        }
        catch (err) {
            setStatus(abort.signal.aborted ? "Stopped." : `Failed: ${friendly(err)}`);
        }
        finally {
            setJob(null);
        }
    };
    const upload = (file) => run(async (signal, began) => {
        await uploadFile(file, path, { signal, onProgress: (done) => setStatus(`Uploading ${file.name}: ${speed(done, performance.now() - began)}`) });
        setStatus(`Uploaded ${file.name}: ${speed(file.size, performance.now() - began)}`);
        refetch();
    });
    const measure = (item) => run(async (signal, began) => {
        const file = await openFile(item.id);
        let done = 0;
        for await (const bytes of readRange(file, 0, file.size - 1, { signal, ahead: 8 })) {
            done += bytes.length;
            setStatus(`Reading ${file.name}: ${speed(done, performance.now() - began)}`);
        }
        setStatus(`Read all of ${file.name}: ${speed(done, performance.now() - began)}`);
    });

    return (<SettingsPanel icon={FlaskConical} title="Try it" description="Everything here goes straight between this browser and Telegram.">
      {!canStream() && <p role="alert" className="text-sm text-destructive">Reload this page once: playing and saving need the page's helper, which starts on the second visit.</p>}
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); setPath(folder); }}>
        <Input aria-label="Folder" value={folder} onChange={(e) => setFolder(e.target.value)}/>
        <Button type="submit" variant="outline">Open folder</Button>
        <Button type="button" disabled={!!job} onClick={() => picker.current.click()}>Upload here</Button>
        <input ref={picker} type="file" className="hidden" aria-label="File to upload" onChange={(e) => { const [file] = e.target.files; e.target.value = ""; if (file) upload(file); }}/>
      </form>
      <p role="status" className="text-sm min-h-5">{status} {job && <Button size="sm" variant="ghost" onClick={() => job.abort()}>Stop</Button>}</p>
      {error && <p role="alert" className="text-sm text-destructive">{error.message}</p>}
      {playing && <video key={playing} src={streamUrl(playing)} controls autoPlay className="w-full max-h-[60vh] bg-black rounded-lg" onError={(e) => setStatus(`This video didn't play: ${e.currentTarget.error?.message || "unknown reason"}`)}/>}
      <ul className="grid gap-1">
        {files.map((f) => (<li key={f.id} className="flex items-center gap-2 text-sm min-w-0">
            <span className="truncate flex-1">{f.file_name} <span className="text-muted-foreground">{formatBytes(f.file_size)}</span></span>
            {f.file_type === "video" && <Button size="sm" variant="outline" onClick={() => setPlaying(f.id)}>Play</Button>}
            <Button size="sm" variant="outline" onClick={() => run((signal) => saveToDisk(f.id, { signal, onProgress: (done, total) => setStatus(`Saving ${f.file_name}: ${Math.floor((done / total) * 100)}%`) }))}>Download</Button>
            <Button size="sm" variant="ghost" disabled={!!job} onClick={() => measure(f)}>Speed</Button>
          </li>))}
      </ul>
    </SettingsPanel>);
};

const TelegramTrial = () => {
    const { status } = useTelegram();
    useEffect(serveTelegram, []);
    return (<AuthWrapper>
      <div className="flex-1 min-h-0 overflow-y-auto bg-background text-foreground select-text">
        <div className="max-w-3xl mx-auto p-4 sm:p-6 grid gap-4">
          <h1 className="text-lg font-semibold">Telegram direct: trial</h1>
          <TelegramPanel />
          {status === "ready" && <Tests />}
        </div>
      </div>
    </AuthWrapper>);
};
export default TelegramTrial;
