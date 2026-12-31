import { useState, useEffect } from "react";
import Lightbox from "yet-another-react-lightbox";
import "yet-another-react-lightbox/styles.css";
import Zoom from "yet-another-react-lightbox/plugins/zoom";
import Thumbnails from "yet-another-react-lightbox/plugins/thumbnails";
import "yet-another-react-lightbox/plugins/thumbnails.css";
import Slideshow from "yet-another-react-lightbox/plugins/slideshow";
import Fullscreen from "yet-another-react-lightbox/plugins/fullscreen";
import Download from "yet-another-react-lightbox/plugins/download";
import Counter from "yet-another-react-lightbox/plugins/counter";
import "yet-another-react-lightbox/plugins/counter.css";
import { Info, Loader2 } from "lucide-react";
import { useIsMobile } from "@/hooks/use-mobile";
import { PhotoDetailsPanel } from "./PhotoDetailsPanel";
import { Thumbnail } from "@/features/explorer/Thumbnail";
import { SourceBadge } from "@/features/telegram/SourceBadge";
import { SourceDialog } from "@/features/telegram/SourceDialog";
import { canReadWhole, isPicture, useWholeFile } from "@/features/telegram/useWholeFile";
import { wholeUrl } from "@/features/telegram/wholeFiles";
import { downloadManager } from "@/features/transfers/downloadManager";
// images: [{ url, fileName, id?, item? }]; the id (a TeleStore file) turns on the Details panel, and the
// item (one of the person's own files) lets it come straight from Telegram
export const ImageViewer = ({ imageUrl, fileName, images, initialIndex = 0, onClose }) => {
    const [index, setIndex] = useState(initialIndex);
    const count = images?.length || 0;
    const shown = count ? images[((index % count) + count) % count] : null;
    const ownPicture = (img) => Boolean(img?.item && isPicture(img.fileName) && canReadWhole(img.item, img.url));
    const source = useWholeFile(ownPicture(shown) ? shown.item : null, shown?.url);
    // Another photo of the folder is only read from Telegram when it's opened; until then its slide waits
    const addressOf = (img) => {
        if (img === shown) return source.url;
        return ownPicture(img) && !source.fromServer ? wholeUrl(img.id) : img.url;
    };
    // Construct slides list
    const slides = (images && images.length > 0)
        ? images.map((img) => {
            const src = addressOf(img);
            return {
                ...(src ? { src } : { type: "waiting" }),
                title: img.fileName,
                fileId: img.id,
                item: img.item,
                address: img.url,
                download: `${img.url}&download=1`,
            };
        })
        : imageUrl
            ? [{ src: imageUrl, title: fileName || "Image", download: `${imageUrl}&download=1` }]
            : [];
    const [detailsOpen, setDetailsOpen] = useState(false);
    const isMobile = useIsMobile();
    useEffect(() => {
        setIndex(initialIndex);
    }, [initialIndex]);
    if (slides.length === 0)
        return null;
    const fileId = slides[((index % slides.length) + slides.length) % slides.length]?.fileId;
    const detailsButton = fileId ? (<button key="details" type="button" className="yarl__button" onClick={() => setDetailsOpen((v) => !v)} aria-label="Details" title="Details" aria-pressed={detailsOpen}>
        <Info className="yarl__icon" strokeWidth={1.75}/>
      </button>) : null;
    if (source.status === "ask") return <SourceDialog action="open" source={source} name={shown.fileName} onClose={onClose}/>;
    const through = source.direct ? "telegram" : shown?.item && source.url && !source.url.startsWith("blob:") ? "server" : null;
    return (<Lightbox open={true} close={onClose} index={index} slides={slides} on={{
            view: ({ index: newIndex }) => setIndex(newIndex),
        }} plugins={[Zoom, Thumbnails, Slideshow, Fullscreen, Download, Counter]} toolbar={{ buttons: detailsButton ? [detailsButton, "close"] : ["close"] }} download={{
            // Through Transfers, so it comes straight from Telegram too
            download: ({ slide, saveAs }) => (slide.item && canReadWhole(slide.item, slide.address)
                ? downloadManager.addDownload(slide.address, slide.title, slide.item)
                : saveAs(slide.download, slide.title)),
        }} zoom={{
            maxZoomPixelRatio: 5,
            zoomInMultiplier: 1.5,
            doubleTapDelay: 300,
            doubleClickDelay: 300,
            doubleClickMaxStops: 2,
            keyboardMoveDistance: 50,
            wheelZoomDistanceFactor: 100,
            pinchZoomDistanceFactor: 100,
            scrollToZoom: true,
        }} thumbnails={{
            position: "bottom",
            width: 80,
            height: 50,
            border: 2,
            borderRadius: 4,
            padding: 4,
            gap: 8,
            showToggle: true,
        }} slideshow={{
            autoplay: false,
            delay: 3000,
        }} carousel={{
            finite: false,
            preload: 2,
        }} render={{
            slide: ({ slide }) => (slide.type === "waiting" ? <Loader2 className="w-8 h-8 animate-spin text-white/70" role="status" aria-label={`Loading ${slide.title}`}/> : undefined),
            // Small pictures in the strip, not every full photo of the folder
            thumbnail: ({ slide }) => (slide.item ? <Thumbnail item={slide.item} size="fill"/> : undefined),
            buttonPrev: slides.length <= 1 ? () => null : undefined,
            buttonNext: slides.length <= 1 ? () => null : undefined,
            controls: () => (<>
              {/* Under the toolbar, which already fills a phone's width */}
              {through && <div className="absolute top-14 inset-x-0 flex justify-center pointer-events-none"><SourceBadge direct={through === "telegram"} className="bg-black/60 text-white/80"/></div>}
              {detailsOpen && fileId && <PhotoDetailsPanel fileId={fileId} isMobile={isMobile} onClose={() => setDetailsOpen(false)}/>}
            </>),
        }}/>);
};
