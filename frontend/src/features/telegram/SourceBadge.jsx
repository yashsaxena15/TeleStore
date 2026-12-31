import { cn } from "@/lib/utils";

/** Says whether what's playing comes straight from Telegram or through the server (`short`: in a word). */
export const SourceBadge = ({ direct, short, className }) => {
    const [full, word] = direct ? ["Direct from Telegram", "Direct"] : ["Through server", "Server"];
    return (<span title={direct ? "Straight from Telegram to this browser" : "Through the TeleStore server"} className={cn("shrink-0 px-1.5 py-0.5 rounded text-[10px] font-medium whitespace-nowrap", className)}>
      {short ? word : <><span className="sm:hidden">{word}</span><span className="hidden sm:inline">{full}</span></>}
    </span>);
};
