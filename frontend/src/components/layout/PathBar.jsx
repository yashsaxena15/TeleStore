// A folder path that always fits its row, like Google Drive's: the first folder, a "…" button with
// the folders in between, then as many of the last folders as there's room for. The current folder
// can open a ▾ menu of actions for it. Used by the Files top bar and the folder picker.
import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Folder, MoreHorizontal } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { hiddenCrumbs } from "@/lib/breadcrumbs";
import { cn } from "@/lib/utils";

const SIZES = {
    md: { crumb: "px-1.5 py-1 text-[13px] max-w-[220px]", icon: "h-3.5 w-3.5", gap: "gap-0.5", more: "h-7 w-7" },
    sm: { crumb: "px-1.5 py-0.5 text-xs max-w-[160px]", icon: "h-3 w-3", gap: "gap-1", more: "h-6 w-6" },
};

/**
 * @param segments    folder names, first to current
 * @param onNavigate  (index) => open that folder
 * @param firstIcon   icon before the first folder (Home, Inbox…)
 * @param currentMenu actions for the current folder: [{ id, label, icon, onSelect }] ({ separator: true } between)
 */
export function PathBar({ segments, onNavigate, firstIcon: FirstIcon, currentMenu, size = "md", className, label = "Breadcrumb" }) {
    const s = SIZES[size];
    const rowRef = useRef(null);
    const measureRef = useRef(null);
    const [hidden, setHidden] = useState([]);
    const key = segments.join("\u0000");

    // Which folders fit: measured from an invisible copy of the full path, again whenever the row resizes
    useLayoutEffect(() => {
        const row = rowRef.current;
        const measure = measureRef.current;
        if (!row || !measure) return;
        const fit = () => {
            const widths = [...measure.children].map((el) => el.getBoundingClientRect().width);
            const next = hiddenCrumbs(widths, row.clientWidth);
            // Only a real change re-renders (a new but equal list would on every resize)
            setHidden((prev) => (prev.length === next.length && prev.every((v, i) => v === next[i]) ? prev : next));
        };
        fit();
        const observer = new ResizeObserver(fit);
        observer.observe(row);
        return () => observer.disconnect();
    }, [key, size]);

    const last = segments.length - 1;
    const crumbClass = (isLast) => cn("flex items-center gap-1.5 rounded-md truncate transition-colors", s.crumb,
        isLast ? "text-foreground font-semibold" : "text-muted-foreground hover:text-foreground hover:bg-muted/60");
    const chevron = <ChevronRight className={cn(s.icon, "text-muted-foreground/60 shrink-0")} aria-hidden="true"/>;
    const content = (index) => (<>
        {index === 0 && FirstIcon && <FirstIcon className={cn(s.icon, "shrink-0")}/>}
        <span className="truncate">{segments[index]}</span>
      </>);

    const crumb = (index) => {
        const isLast = index === last;
        if (isLast && currentMenu?.length) {
            return (<DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" aria-current="page" title={segments[index]} className={cn(crumbClass(true), "hover:bg-muted/60")}>
                    {content(index)}
                    <ChevronDown className={cn(s.icon, "shrink-0 text-muted-foreground")}/>
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-56">
                  {currentMenu.map((item, i) => item.separator
                    ? <DropdownMenuSeparator key={`sep-${i}`}/>
                    : (<DropdownMenuItem key={item.id} onSelect={item.onSelect} className="gap-2">
                        {item.icon && <item.icon className="h-4 w-4 text-muted-foreground"/>}{item.label}
                      </DropdownMenuItem>))}
                </DropdownMenuContent>
              </DropdownMenu>);
        }
        return (<button type="button" onClick={() => !isLast && onNavigate(index)} aria-current={isLast ? "page" : undefined} title={segments[index]} className={crumbClass(isLast)}>
            {content(index)}
          </button>);
    };

    const shown = segments.map((_, i) => i).filter((i) => !hidden.includes(i));
    return (<nav ref={rowRef} aria-label={label} className={cn("relative flex items-center min-w-0 overflow-hidden whitespace-nowrap", s.gap, className)}>
      {/* Invisible copy of the whole path, only to measure each folder's width */}
      <div ref={measureRef} aria-hidden="true" className={cn("absolute left-0 top-0 flex invisible pointer-events-none", s.gap)}>
        {segments.map((_, i) => (<span key={i} className={cn("flex items-center gap-1.5 shrink-0", s.crumb, i === last && "font-semibold")}>
            {content(i)}{i === last && currentMenu?.length ? <ChevronDown className={s.icon}/> : null}
          </span>))}
      </div>

      {shown.map((index, pos) => (<div key={`${segments[index]}-${index}`} className={cn("flex items-center min-w-0", s.gap, index === last ? "shrink" : "shrink-0")}>
          {pos > 0 && chevron}
          {pos === 1 && hidden.length > 0 && (<>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" className={cn("grid place-items-center rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/60 shrink-0", s.more)} aria-label={`Show ${hidden.length} more folder${hidden.length > 1 ? "s" : ""} in the path`} title="Show path">
                    <MoreHorizontal className={s.icon}/>
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-w-[320px]">
                  {hidden.map((i) => (<DropdownMenuItem key={i} onSelect={() => onNavigate(i)} className="gap-2" style={{ paddingLeft: `${8 + (i - 1) * 8}px` }}>
                      <Folder className="h-4 w-4 shrink-0 text-muted-foreground"/><span className="truncate">{segments[i]}</span>
                    </DropdownMenuItem>))}
                </DropdownMenuContent>
              </DropdownMenu>
              {chevron}
            </>)}
          {crumb(index)}
        </div>))}
    </nav>);
}
