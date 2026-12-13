package com.backendforge.telestore.ui.photos.places

import android.content.Context
import android.graphics.Bitmap
import android.util.LruCache
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.GenericShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.maplibre.android.MapLibre
import org.maplibre.android.camera.CameraPosition
import org.maplibre.android.geometry.LatLng
import org.maplibre.android.snapshotter.MapSnapshotter

/**
 * What the Places map and the small maps share: the looks (free, no keys), MapLibre's start, the
 * photo bubble, and a small still map with a photo at its place (Collections' card, a photo's details).
 */
object MapLooks {
    /** Satellite pictures (Esri World Imagery) with place names on top. */
    val SATELLITE = """
        {"version":8,
         "sources":{
           "imagery":{"type":"raster","tileSize":256,"maxzoom":19,"attribution":"Imagery © Esri, Maxar, Earthstar Geographics",
             "tiles":["https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"]},
           "labels":{"type":"raster","tileSize":256,"maxzoom":19,"attribution":"Places © Esri",
             "tiles":["https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}"]}},
         "layers":[
           {"id":"background","type":"background","paint":{"background-color":"#0b0f14"}},
           {"id":"imagery","type":"raster","source":"imagery"},
           {"id":"labels","type":"raster","source":"labels"}]}
    """.trimIndent()

    /** A dark street map from OpenStreetMap data (OpenFreeMap's "fiord"). */
    const val STREETS_DARK = "https://tiles.openfreemap.org/styles/fiord"

    const val CREDITS_DARK = "© OpenFreeMap / OpenMapTiles / OSM"

    private var started = false

    /** MapLibre must be started once before any map or snapshot is made. */
    fun start(context: Context) {
        if (!started) {
            MapLibre.getInstance(context.applicationContext)
            started = true
        }
    }
}

/** A photo in a round black frame with a point under it. Its point's tip is the composable's bottom centre. */
@Composable
fun PhotoBubble(size: Dp, modifier: Modifier = Modifier, picture: @Composable () -> Unit) {
    val tail = 10.dp
    Box(modifier.size(width = size, height = size + tail), contentAlignment = Alignment.TopCenter) {
        Box(
            Modifier.align(Alignment.BottomCenter).size(width = 16.dp, height = tail + 2.dp)
                .background(Color.Black, GenericShape { s, _ -> moveTo(0f, 0f); lineTo(s.width, 0f); lineTo(s.width / 2, s.height); close() }),
        )
        Box(
            Modifier.size(size).shadow(6.dp, CircleShape).clip(CircleShape).background(Color.Black).padding(3.dp).clip(CircleShape)
                .background(Color(0xFF303134)),
        ) { picture() }
    }
}

/** Pops up from its point when it first shows, with a small spring. */
@Composable
fun Modifier.popIn(): Modifier {
    var shown by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { shown = true }
    val scale by animateFloatAsState(if (shown) 1f else 0.4f, spring(dampingRatio = Spring.DampingRatioMediumBouncy, stiffness = Spring.StiffnessMediumLow), label = "pop")
    return graphicsLayer { scaleX = scale; scaleY = scale; transformOrigin = TransformOrigin(0.5f, 1f) }
}

private val stills = LruCache<String, Bitmap>(12)

/**
 * A small dark street map that doesn't move, with [picture] in a bubble at (lat, lon) in the
 * middle. It's a picture of the map (MapLibre's snapshotter), so it scrolls in lists like any image.
 */
@Composable
fun StillMap(lat: Double, lon: Double, zoom: Double, modifier: Modifier = Modifier, bubble: Dp = 60.dp, picture: @Composable () -> Unit) {
    val context = LocalContext.current
    BoxWithConstraints(modifier.background(Color(0xFF2B3447))) {
        val density = LocalDensity.current
        val wPx = with(density) { maxWidth.roundToPx() }
        val hPx = with(density) { maxHeight.roundToPx() }
        // The place sits half a bubble below the middle, so the bubble itself is centred
        val wDp = maxWidth.value.toInt()
        val hDp = maxHeight.value.toInt()
        val key = "%.5f,%.5f,%.1f,%dx%d".format(java.util.Locale.US, lat, lon, zoom, wPx, hPx)
        var still by remember(key) { mutableStateOf<Bitmap?>(stills.get(key)) }
        DisposableEffect(key) {
            if (still != null || wDp <= 0 || hDp <= 0) return@DisposableEffect onDispose { }
            MapLooks.start(context)
            val snapshotter = MapSnapshotter(
                context,
                // Sizes in dp, drawn at the screen's density so names and roads stay sharp
                MapSnapshotter.Options(wDp, hDp)
                    .withStyle(MapLooks.STREETS_DARK)
                    .withPixelRatio(density.density)
                    .withLogo(false)
                    .withCameraPosition(CameraPosition.Builder().target(LatLng(lat, lon)).zoom(zoom).padding(0.0, bubble.value.toDouble(), 0.0, 0.0).build()),
            )
            snapshotter.start({ snap ->
                stills.put(key, snap.bitmap)
                still = snap.bitmap
            }, { })
            onDispose { snapshotter.cancel() }
        }
        still?.let { Image(it.asImageBitmap(), contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize()) }
        Text(
            MapLooks.CREDITS_DARK, color = Color(0xFF404040), fontSize = 8.sp,
            modifier = Modifier.align(Alignment.BottomEnd).padding(8.dp).clip(CircleShape).background(Color.White.copy(alpha = 0.8f)).padding(horizontal = 6.dp, vertical = 1.dp),
        )
        if (still != null) {
            val bubblePx = with(density) { bubble.roundToPx() }
            val tailPx = with(density) { 10.dp.roundToPx() }
            PhotoBubble(
                bubble,
                Modifier.offset { IntOffset(wPx / 2 - bubblePx / 2, (hPx / 2 + bubblePx / 2) - (bubblePx + tailPx)) }.popIn(),
                picture,
            )
        }
    }
}
