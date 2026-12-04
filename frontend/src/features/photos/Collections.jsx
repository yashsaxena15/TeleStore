// Collections, as in Google Photos (and the app): Favourites and Trash as two big buttons, an
// Albums card (its four first albums' covers) that opens all the albums, then a list: Videos,
// Recently added, Archive and Locked. (The app also has "On this device"; a browser can't see the phone.)
import { useQuery } from "@tanstack/react-query";
import { Archive, ArrowLeft, ChevronRight, History, Images, Loader2, Lock, PlayCircle, Star, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { apiFileToFileItem } from "@/features/explorer/fileTypes";
import { Thumbnail } from "@/features/explorer/Thumbnail";
import { albumNames, PHOTOS_FOLDER } from "./timeline";

/** The albums: the backup's folders, A to Z (shared with the selection sheet's "Add to album"). */
export const useAlbums = () => useQuery({
    queryKey: ["photos", "albums", PHOTOS_FOLDER],
    queryFn: async () => albumNames((await api.fetchFiles(PHOTOS_FOLDER, 1, 500)).files),
    staleTime: 60_000,
});

/** An album's newest photo, or an icon while there is none. */
export const AlbumCover = ({ name, className = "" }) => {
    const cover = useQuery({
        queryKey: ["photos", "cover", name],
        queryFn: async () => {
            const res = await api.fetchMedia(`${PHOTOS_FOLDER}/${name}`, 1, 1);
            return res.files?.[0] ? apiFileToFileItem(res.files[0]) : null;
        },
        staleTime: 5 * 60_000,
    });
    return (<span className={`block overflow-hidden bg-muted ${className}`}>
      {cover.data ? <Thumbnail item={cover.data} size="fill"/> : <span className="w-full h-full grid place-items-center"><Images className="w-8 h-8 text-primary"/></span>}
    </span>);
};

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

export const Collections = ({ onBack, onOpen }) => {
    const albums = useAlbums();
    const covers = (albums.data || []).slice(0, 4);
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
                : covers.length ? [0, 1, 2, 3].map((n) => (covers[n] ? <AlbumCover key={n} name={covers[n]} className="w-full h-full"/> : <span key={n} className="bg-muted"/>))
                    : <span className="col-span-2 row-span-2 grid place-items-center"><Images className="w-9 h-9 text-primary"/></span>}
            </span>
            <span className="block mt-1.5 px-0.5 group-hover:underline">Albums</span>
            <span className="block px-0.5 text-sm text-muted-foreground">{albums.data ? `${albums.data.length} album${albums.data.length === 1 ? "" : "s"}` : " "}</span>
          </button>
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

/** Every album as a tile with its cover (Collections › Albums). */
export const AlbumsPage = ({ onBack, onOpen }) => {
    const albums = useAlbums();
    return (<div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar">
      <Header title="Albums" back="Back to Collections" onBack={onBack}/>
      <div className="px-4 sm:px-6 pb-8 max-w-5xl">
        {albums.isLoading && <Loader2 className="w-5 h-5 animate-spin text-muted-foreground"/>}
        {albums.data?.length === 0 && <p className="text-sm text-muted-foreground">Each phone album you back up gets its own album here. Make your own with + on Photos.</p>}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
          {albums.data?.map((name) => (<button key={name} type="button" onClick={() => onOpen({ kind: "album", name })} className="text-left group">
              <AlbumCover name={name} className="aspect-square rounded-2xl"/>
              <span className="block mt-1.5 px-0.5 truncate group-hover:underline">{name}</span>
            </button>))}
        </div>
      </div>
    </div>);
};
