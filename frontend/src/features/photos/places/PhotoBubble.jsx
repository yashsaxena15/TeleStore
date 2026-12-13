// The photo bubble on maps: a round photo with a black ring and a point (as Google Photos' map).
import { Thumbnail } from "@/features/explorer/Thumbnail";
import { cn } from "@/lib/utils";

/** A photo in a round frame with a point at the bottom, drawn so the point's tip is at (0, 0) of
 * where [style] puts it. [pop]: it springs up from its point when it first shows. A new photo fades in. */
export const PhotoBubble = ({ item, size = 64, pop = false, className, style }) => (<div className={cn("pointer-events-none absolute left-0 top-0", className)} style={style} aria-hidden="true">
    <div className="relative -translate-x-1/2 -translate-y-full" style={{ width: size, height: size + 9 }}>
      <div className={cn("absolute inset-0 origin-bottom", pop && "animate-places-pop")}>
        <span className="absolute left-1/2 bottom-0 -translate-x-1/2 w-0 h-0 border-x-[7px] border-x-transparent border-t-[10px] border-t-black"/>
        <span className="absolute inset-x-0 top-0 rounded-full bg-black p-[3px] shadow-lg" style={{ height: size }}>
          <span key={item?.id} className="block w-full h-full rounded-full overflow-hidden bg-neutral-800 animate-[places-fade_300ms_ease-out]">
            {item && <Thumbnail item={item} size="fill"/>}
          </span>
        </span>
      </div>
    </div>
  </div>);
