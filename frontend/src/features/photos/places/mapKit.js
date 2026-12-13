// What the Places map and the small maps share: MapLibre, loaded only when a map is shown (it's
// big), and the places list.
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { toPlaceItems } from "./placesMath";

let loading = null;
/** MapLibre's module (with its CSS), loaded once. */
export function loadMapLibre() {
    if (!loading) {
        loading = Promise.all([import("maplibre-gl"), import("maplibre-gl/dist/maplibre-gl.css")])
            .then(([mod]) => mod.default || mod)
            .catch((e) => { loading = null; throw e; });
    }
    return loading;
}

/** MapLibre once it's loaded (null before; { error } if it couldn't load). */
export function useMapLibre() {
    const [lib, setLib] = useState(null);
    useEffect(() => {
        let live = true;
        loadMapLibre().then((m) => live && setLib(m), (error) => live && setLib({ error }));
        return () => { live = false; };
    }, []);
    return lib;
}

export const PLACES_KEY = ["photos", "places"];

/** The library's photos with a place ({ items, reading }); asks again while places are still being read. */
export const usePlaces = ({ enabled = true } = {}) => useQuery({
    queryKey: PLACES_KEY,
    queryFn: async () => {
        const res = await api.fetchPlaces();
        return { items: toPlaceItems(res.places || []), reading: res.reading || 0 };
    },
    enabled,
    staleTime: 60_000,
    refetchInterval: (query) => ((query.state.data?.reading || 0) > 0 ? 20_000 : false),
});
