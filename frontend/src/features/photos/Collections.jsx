// Collections, as in Google Photos (and the app): Favourites and Trash as two big buttons, an
// Albums card (its four first albums' covers) that opens all the albums, then a list: Videos,
// Recently added, Archive and Locked. (The app also has "On this device"; a browser can't see the phone.)
// Next to Albums, Places: a small map at the busiest spot, with its newest photo; it opens the map.
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Archive, ArrowLeft, ChevronRight, History, Images, Loader2, Lock, MapPin, PlayCircle, Star, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { apiFileToFileItem } from "@/features/explorer/fileTypes";
import { Thumbnail } from "@/features/explorer/Thumbnail";
import { itemCount } from "./timeline";
import { usePlaces } from "./places/mapKit";
import { busiest } from "./places/placesMath";
import { MiniMap } from "./places/MiniMap";

export const ALBUMS_KEY = ["photos", "albums"];

/** Your albums ({ id, name, count, cover }, A to Z) and the phone folders photos were backed up
 * from ({ name, count, cover }); shared with the selection sheet's "Add to album". */
export const useAlbums = () => useQuery({
    queryKey: ALBUMS_KEY,
    queryFn: async () => {
        const res = await api.fetchAlbums();
        return { albums: res.albums || [], folders: res.folders || [] };
    },
    staleTime: 60_000,
});

/** An album's cover (its newest photo), or an icon while it has none. */
export const AlbumCover = ({ album, className = "" }) => (<span className={`block overflow-hidden bg-muted ${className}`}>
    {album?.cover ? <Thumbnail item={apiFileToFileItem(album.cover)} size="fill"/> : <span className="w-full h-full grid place-items-center"><Images className="w-8 h-8 text-primary"/></span>}
  </span>);

/** Tiles of albums (or phone folders), each with its cover, name and count. */
const AlbumGrid = ({ list, onOpen }) => (<div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
    {list.map((a) => (<button key={a.id || a.name} type="button" onClick={() => onOpen(a)} className="text-left group" aria-label={`${a.name}, ${itemCount(a.count)}`}>
        <AlbumCover album={a} className="aspect-square rounded-2xl"/>
        <span className="block mt-1.5 px-0.5 truncate group-hover:underline">{a.name}</span>
        <span className="block px-0.5 text-sm text-muted-foreground">{itemCount(a.count)}</span>
      </button>))}
  </div>);

const Header = ({ title, back, onBack }) => (<div className="flex items-center gap-2 px-2 sm:px-4 h-16">
    <button type="button" onClick={onBack} className="w-10 h-10 grid place-items-center rounded-full hover:bg-muted" aria-label={back}><ArrowLeft className="w-5 h-5"/></button>
    <h1 className="text-xl">{title}</h1>
  </div>);

/** Favourites and Trash: big rounded buttons side by side. */
const Pill = ({ icon: Icon, label, onClick }) => (<button type="button" onClick={onClick} className="flex items-center justify-center gap-3 rounded-full bg-card hover:bg-muted transition-colors h-14 px-5">
    <Icon className="w-5 h-5"/><span>{label}</span>
  </button>);

/** One row of the list at the bottom: icon, label, divider. */
const ListRow = ({ icon: Icon, label, onClick }) => (<li className="border-b border-border last:border-b-0">
    <button type="button" onClick={onClick} className="w-full flex items-center gap-5 px-2 py-4 hover:bg-muted rounded-lg text-left">
      <Icon className="w-6 h-6 text-muted-foreground"/>
      <span className="flex-1 text-base">{label}</span>
      <ChevronRight className="w-5 h-5 text-muted-foreground" aria-hidden="true"/>
    </button>
  </li>);

/** The Places card: the busiest spot on a small map, its newest photo in the bubble. */
const PlacesCard = ({ onOpen }) => {
    const places = usePlaces();
    const spot = useMemo(() => busiest(places.data?.items || []), [places.data]);
    return (<button type="button" onClick={onOpen} className="text-left group" aria-label="Places">
      {spot ? <MiniMap lat={spot.lat} lon={spot.lon} item={spot.item} zoom={10} bubble={56} className="aspect-square rounded-2xl"/>
          : (<span className="aspect-square rounded-2xl bg-muted grid place-items-center">
              {places.isLoading ? <Loader2 className="w-5 h-5 animate-spin text-muted-foreground"/> : <MapPin className="w-9 h-9 text-primary"/>}
            </span>)}
      <span className="block mt-1.5 px-0.5 group-hover:underline">Places</span>
      <span className="block px-0.5 text-sm text-muted-foreground">{places.data ? itemCount(places.data.items.length) : "\u00a0"}</span>
    </button>);
};

export const Collections = ({ onBack, onOpen }) => {
    const albums = useAlbums();
    const all = [...(albums.data?.albums || []), ...(albums.data?.folders || [])];
    const covers = all.slice(0, 4);
    return (<div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar">
      <Header title="Collections" back="Back to Photos" onBack={onBack}/>
      <div className="px-4 sm:px-6 pb-8 max-w-3xl">
        <div className="grid grid-cols-2 gap-3">
          <Pill icon={Star} label="Favourites" onClick={() => onOpen({ kind: "starred" })}/>
          <Pill icon={Trash2} label="Trash" onClick={() => onOpen({ kind: "trash" })}/>
        </div>
        <div className="grid grid-cols-2 gap-4 mt-6">
          <button type="button" onClick={() => onOpen({ kind: "albums" })} className="text-left group" aria-label="Albums">
            {/* A 2×2 collage of album covers */}
            <span className="grid grid-cols-2 gap-0.5 aspect-square rounded-2xl overflow-hidden bg-muted">
              {albums.isLoading ? <span className="col-span-2 row-span-2 grid place-items-center"><Loader2 className="w-5 h-5 animate-spin text-muted-foreground"/></span>
                : covers.length ? [0, 1, 2, 3].map((n) => (covers[n] ? <AlbumCover key={n} album={covers[n]} className="w-full h-full"/> : <span key={n} className="bg-muted"/>))
                    : <span className="col-span-2 row-span-2 grid place-items-center"><Images className="w-9 h-9 text-primary"/></span>}
            </span>
            <span className="block mt-1.5 px-0.5 group-hover:underline">Albums</span>
            <span className="block px-0.5 text-sm text-muted-foreground">{albums.data ? `${all.length} album${all.length === 1 ? "" : "s"}` : " "}</span>
          </button>
          <PlacesCard onOpen={() => onOpen({ kind: "places" })}/>
        </div>
        <ul className="mt-6">
          <ListRow icon={PlayCircle} label="Videos" onClick={() => onOpen({ kind: "videos" })}/>
          <ListRow icon={History} label="Recently added" onClick={() => onOpen({ kind: "recent" })}/>
          <ListRow icon={Archive} label="Archive" onClick={() => onOpen({ kind: "archive" })}/>
          <ListRow icon={Lock} label="Locked" onClick={() => onOpen({ kind: "locked" })}/>
        </ul>
      </div>
    </div>);
};

/** Collections › Albums: your albums, then the phone folders photos were backed up from (these fill
 * themselves). A photo can be in many albums; taking it out of one keeps it in Photos. */
export const AlbumsPage = ({ onBack, onOpen }) => {
    const albums = useAlbums();
    const mine = albums.data?.albums || [];
    const folders = albums.data?.folders || [];
    return (<div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar">
      <Header title="Albums" back="Back to Collections" onBack={onBack}/>
      <div className="px-4 sm:px-6 pb-8 max-w-5xl">
        {albums.isLoading && <Loader2 className="w-5 h-5 animate-spin text-muted-foreground"/>}
        {albums.isError && <p className="text-sm text-muted-foreground">{albums.error?.message || "Couldn't load your albums."}</p>}
        {albums.data && mine.length === 0 && <p className="text-sm text-muted-foreground pb-4">No albums yet. Make one with + on Photos, or select photos and choose Add to album.</p>}
        <AlbumGrid list={mine} onOpen={(a) => onOpen({ kind: "album", id: a.id, name: a.name })}/>
        {folders.length > 0 && (<>
            <h2 className="text-lg pt-8 pb-3">From your phone</h2>
            <AlbumGrid list={folders} onOpen={(f) => onOpen({ kind: "folder", name: f.name })}/>
          </>)}
      </div>
    </div>);
};
