package com.backendforge.telestore.ui.photos.places

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.PointF
import android.location.Location
import android.location.LocationManager
import android.os.Bundle
import android.view.Gravity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.VectorConverter
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.MyLocation
import androidx.compose.material.icons.filled.PlayCircleOutline
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.backendforge.telestore.core.FileItem
import com.backendforge.telestore.core.FileKind
import com.backendforge.telestore.core.MapBounds
import com.backendforge.telestore.core.PhotoHeadings
import com.backendforge.telestore.core.PhotoPlaces
import com.backendforge.telestore.core.PlacedPhoto
import com.backendforge.telestore.core.TeleStoreApi
import com.backendforge.telestore.core.Timeline
import com.backendforge.telestore.data.AppContainer
import com.backendforge.telestore.ui.components.FileThumbnail
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.maplibre.android.camera.CameraUpdateFactory
import org.maplibre.android.geometry.LatLng
import org.maplibre.android.maps.MapLibreMap
import org.maplibre.android.maps.MapView
import org.maplibre.android.maps.Style
import org.maplibre.android.style.expressions.Expression.heatmapDensity
import org.maplibre.android.style.expressions.Expression.interpolate
import org.maplibre.android.style.expressions.Expression.linear
import org.maplibre.android.style.expressions.Expression.rgba
import org.maplibre.android.style.expressions.Expression.stop
import org.maplibre.android.style.expressions.Expression.zoom
import org.maplibre.android.style.layers.CircleLayer
import org.maplibre.android.style.layers.HeatmapLayer
import org.maplibre.android.style.layers.PropertyFactory.circleColor
import org.maplibre.android.style.layers.PropertyFactory.circleOpacity
import org.maplibre.android.style.layers.PropertyFactory.circleRadius
import org.maplibre.android.style.layers.PropertyFactory.circleStrokeColor
import org.maplibre.android.style.layers.PropertyFactory.circleStrokeWidth
import org.maplibre.android.style.layers.PropertyFactory.heatmapColor
import org.maplibre.android.style.layers.PropertyFactory.heatmapIntensity
import org.maplibre.android.style.layers.PropertyFactory.heatmapOpacity
import org.maplibre.android.style.layers.PropertyFactory.heatmapRadius
import org.maplibre.android.style.sources.GeoJsonSource
import org.maplibre.geojson.Feature
import org.maplibre.geojson.FeatureCollection
import org.maplibre.geojson.Point
import java.time.LocalDate
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt

private val PEEK = 104.dp // the sheet's handle, count and dates
private const val SLIDE_MS = 380
private const val TAP_DP = 28f
private const val PREFS = "photos_places"
private const val MAP_TYPE = "map_type"
private val BUTTON_TINT = Color(0xFFE6E3C8)

/** One row of the sheet's grid: a day's heading or a photo. */
private sealed interface SheetEntry {
    data class Day(val date: LocalDate?, val first: PlacedPhoto) : SheetEntry
    data class Photo(val photo: PlacedPhoto) : SheetEntry
}

private fun features(photos: List<PlacedPhoto>): FeatureCollection =
    FeatureCollection.fromFeatures(photos.map { Feature.fromGeometry(Point.fromLngLat(it.lon, it.lat)) })

private fun styleFor(type: String): Style.Builder =
    if (type == "map") Style.Builder().fromUri(MapLooks.STREETS_DARK) else Style.Builder().fromJson(MapLooks.SATELLITE)

/** The heatmap (purple, blue, yellow, pink outside in), the top day's dots and "my location". */
private fun addLayers(style: Style, photos: List<PlacedPhoto>) {
    if (style.getSource("photos") != null) return
    style.addSource(GeoJsonSource("photos", features(photos)))
    style.addSource(GeoJsonSource("day", features(emptyList())))
    style.addSource(GeoJsonSource("me", features(emptyList())))
    style.addLayer(
        HeatmapLayer("heat", "photos").withProperties(
            heatmapColor(
                interpolate(
                    linear(), heatmapDensity(),
                    stop(0, rgba(139, 92, 246, 0)),
                    stop(0.12, rgba(139, 92, 246, 0.55)),
                    stop(0.3, rgba(96, 165, 250, 0.75)),
                    stop(0.55, rgba(250, 204, 21, 0.85)),
                    stop(0.8, rgba(244, 114, 182, 0.95)),
                    stop(1, rgba(236, 72, 153, 1)),
                ),
            ),
            // Low intensity, so a city of photos shows as separate spots (hotter where there are more)
            heatmapIntensity(interpolate(linear(), zoom(), stop(3, 0.04), stop(8, 0.1), stop(11, 0.18), stop(14, 0.35), stop(17, 0.6))),
            heatmapRadius(interpolate(linear(), zoom(), stop(3, 7), stop(8, 11), stop(11, 15), stop(14, 20), stop(17, 28))),
            heatmapOpacity(0.9f),
        ),
    )
    style.addLayer(
        CircleLayer("me", "me").withProperties(
            circleRadius(8f), circleColor("#9aa0a6"), circleStrokeColor("#ffffff"), circleStrokeWidth(2f), circleOpacity(0.9f),
        ),
    )
    style.addLayer(
        CircleLayer("day", "day").withProperties(
            circleRadius(8f), circleColor("#202124"), circleStrokeColor("#ffffff"), circleStrokeWidth(3f),
        ),
    )
}

private fun MapLibreMap.bounds(): MapBounds {
    val b = projection.visibleRegion.latLngBounds
    return MapBounds(b.longitudeWest, b.latitudeSouth, b.longitudeEast, b.latitudeNorth)
}

@SuppressLint("MissingPermission")
private fun lastLocation(context: Context): Location? {
    val manager = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return null
    return manager.getProviders(true).mapNotNull { runCatching { manager.getLastKnownLocation(it) }.getOrNull() }.maxByOrNull { it.time }
}

/**
 * Collections › Places, as Google Photos' map: the whole screen is a satellite map with a heatmap
 * of where photos were taken; a sheet at the bottom lists the photos in view ("921 photos",
 * "July – December, 2026"), by day. Pull it up and the map shows the top day's photos as dots,
 * with the top photo in a bubble that slides to the next as the list scrolls. A tap on the map
 * picks the nearest photo. Back, ⋮ (Satellite / Map) and "my location" float on the map.
 */
@Composable
fun PlacesScreen(container: AppContainer, onBack: () -> Unit, onOpenPhotos: (List<FileItem>, Int) -> Unit) {
    val context = LocalContext.current
    val api = container.api()
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    val prefs = remember { context.getSharedPreferences(PREFS, Context.MODE_PRIVATE) }

    var all by remember { mutableStateOf<List<PlacedPhoto>>(emptyList()) }
    var reading by remember { mutableIntStateOf(0) }
    var loaded by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf<String?>(null) }
    // Places still being read on the server come in as they're found
    LaunchedEffect(Unit) {
        while (true) {
            try {
                val reply = api.photoPlaces()
                all = PhotoPlaces.placed(reply)
                reading = reply.reading
                failed = null
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                failed = e.message ?: "Couldn't load your places."
            }
            loaded = true
            if (reading <= 0) break
            delay(20_000)
        }
    }

    MapLooks.start(context)
    var map by remember { mutableStateOf<MapLibreMap?>(null) }
    var bounds by remember { mutableStateOf<MapBounds?>(null) }
    var moves by remember { mutableIntStateOf(0) } // the camera moved: bubble follows
    var mapType by remember { mutableStateOf(prefs.getString(MAP_TYPE, "satellite") ?: "satellite") }
    var styleReady by remember { mutableIntStateOf(0) }
    val following = remember { booleanArrayOf(false) } // a move made for the bubble keeps the list as it is
    var me by remember { mutableStateOf<Location?>(null) }
    var menu by remember { mutableStateOf(false) }

    val mapView = remember { MapView(context).apply { onCreate(Bundle()) } }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> mapView.onStart()
                Lifecycle.Event.ON_RESUME -> mapView.onResume()
                Lifecycle.Event.ON_PAUSE -> mapView.onPause()
                Lifecycle.Event.ON_STOP -> mapView.onStop()
                else -> {}
            }
        }
        lifecycle.addObserver(observer)
        if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) mapView.onStart()
        if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) mapView.onResume()
        onDispose {
            lifecycle.removeObserver(observer)
            mapView.onPause()
            mapView.onStop()
            mapView.onDestroy()
        }
    }
    LaunchedEffect(mapView) {
        mapView.getMapAsync { m ->
            m.uiSettings.setRotateGesturesEnabled(false)
            m.uiSettings.setTiltGesturesEnabled(false)
            m.uiSettings.setCompassEnabled(false)
            m.uiSettings.setLogoEnabled(false)
            m.uiSettings.setAttributionGravity(Gravity.BOTTOM or Gravity.START)
            m.addOnCameraMoveListener { moves++ }
            m.addOnCameraIdleListener {
                if (following[0]) following[0] = false else bounds = m.bounds()
            }
            m.setStyle(styleFor(mapType)) { style ->
                addLayers(style, all)
                bounds = m.bounds()
                styleReady++
            }
            map = m
        }
    }

    // New places (more read on the server) go on the map as they come
    LaunchedEffect(all, styleReady) {
        map?.style?.getSourceAs<GeoJsonSource>("photos")?.setGeoJson(features(all))
    }
    // Open at the busiest spot, once there are places
    var placed by remember { mutableStateOf(false) }
    LaunchedEffect(all, map) {
        val m = map ?: return@LaunchedEffect
        if (placed || all.isEmpty()) return@LaunchedEffect
        placed = true
        val spot = PhotoPlaces.busiest(all) ?: return@LaunchedEffect
        m.moveCamera(CameraUpdateFactory.newLatLngZoom(LatLng(spot.lat, spot.lon), 10.0))
        bounds = m.bounds()
    }

    val visible = remember(all, bounds) { PhotoPlaces.inView(all, bounds) }
    val days = remember(visible) { PhotoPlaces.byDay(visible) }
    val entries = remember(days) {
        days.flatMap { (date, photos) -> listOf<SheetEntry>(SheetEntry.Day(date, photos.first())) + photos.map { SheetEntry.Photo(it) } }
    }

    BoxWithConstraints(Modifier.fillMaxSize().background(Color.Black)) {
        val boxPx = with(density) { maxHeight.toPx() }
        val peekPx = with(density) { PEEK.toPx() }
        val halfPx = boxPx * 0.5f
        val fullPx = boxPx - with(density) { 76.dp.toPx() }
        val sheet = remember { Animatable(peekPx) }
        val opened by remember { derivedStateOf { sheet.value > peekPx + with(density) { 40.dp.toPx() } } }
        var dragging by remember { mutableStateOf(false) }
        val grid = rememberLazyGridState()

        // The top of the sheet's list picks the bubble's photo
        val top by remember(entries) {
            derivedStateOf {
                when (val e = entries.getOrNull(grid.firstVisibleItemIndex)) {
                    is SheetEntry.Day -> e.first
                    is SheetEntry.Photo -> e.photo
                    null -> null
                }
            }
        }
        // A photo tapped on the map stays in the bubble until the list is scrolled away from it
        var picked by remember { mutableStateOf<Pair<PlacedPhoto, Int>?>(null) }
        val pickedNow by remember { derivedStateOf { picked?.takeIf { it.second == grid.firstVisibleItemIndex }?.first } }
        val focus = if (opened) pickedNow ?: top else null
        val focusDay = remember(focus, days) { focus?.let { f -> days.firstOrNull { (_, photos) -> photos.any { it.item.id == f.item.id } }?.second } }

        // What's in view changed: the list starts again from the top
        LaunchedEffect(entries) { grid.scrollToItem(0) }
        LaunchedEffect(focusDay, opened, styleReady) {
            map?.style?.getSourceAs<GeoJsonSource>("day")?.setGeoJson(features(if (opened) focusDay.orEmpty() else emptyList()))
        }
        LaunchedEffect(me, styleReady) {
            map?.style?.getSourceAs<GeoJsonSource>("me")?.setGeoJson(features(me?.let { listOf(PlacedPhoto(FileItem(id = "me", name = ""), it.latitude, it.longitude, null)) }.orEmpty()))
        }

        // A tap on the map picks the nearest photo in view: the sheet opens at its day
        DisposableEffect(map, visible, entries) {
            val m = map ?: return@DisposableEffect onDispose { }
            val listener = MapLibreMap.OnMapClickListener { point ->
                val at = m.projection.toScreenLocation(point)
                val limit = TAP_DP * density.density
                val best = visible.minByOrNull { p ->
                    val s = m.projection.toScreenLocation(LatLng(p.lat, p.lon))
                    hypot((s.x - at.x).toDouble(), (s.y - at.y).toDouble())
                }?.takeIf { p ->
                    val s = m.projection.toScreenLocation(LatLng(p.lat, p.lon))
                    hypot((s.x - at.x).toDouble(), (s.y - at.y).toDouble()) <= limit
                }
                if (best != null) {
                    scope.launch {
                        if (sheet.value < halfPx) sheet.animateTo(halfPx, spring(dampingRatio = 0.8f, stiffness = Spring.StiffnessMediumLow))
                        val index = entries.indexOfFirst { it is SheetEntry.Photo && it.photo.item.id == best.item.id }
                        val dayIndex = entries.subList(0, index.coerceAtLeast(0) + 1).indexOfLast { it is SheetEntry.Day }
                        if (dayIndex >= 0) grid.animateScrollToItem(dayIndex)
                        picked = best to grid.firstVisibleItemIndex
                    }
                }
                best != null
            }
            m.addOnMapClickListener(listener)
            onDispose { m.removeOnMapClickListener(listener) }
        }

        // The bubble's photo stays in sight above the sheet: the map glides to it when it's out of view
        LaunchedEffect(focus?.item?.id, opened, dragging) {
            val m = map ?: return@LaunchedEffect
            val f = focus ?: return@LaunchedEffect
            if (!opened || dragging) return@LaunchedEffect
            val p = m.projection.toScreenLocation(LatLng(f.lat, f.lon))
            val w = mapView.width.toFloat()
            val above = boxPx - sheet.value
            val margin = with(density) { 100.dp.toPx() }
            if (p.x > margin / 2 && p.x < w - margin / 2 && p.y > margin && p.y < above - margin / 10) return@LaunchedEffect
            following[0] = true
            m.scrollBy(w / 2 - p.x, (above / 2 + margin / 2.5f) - p.y, 550L)
        }

        // The map
        AndroidView(factory = { mapView }, modifier = Modifier.fillMaxSize().padding(bottom = PEEK - 20.dp))

        // The bubble: it slides to a new photo, and follows the map as it moves
        val bubble = 68.dp
        val bubblePx = with(density) { bubble.toPx() }
        val tailPx = with(density) { 10.dp.toPx() }
        val spot = remember { Animatable(Offset.Zero, Offset.VectorConverter) }
        var shownId by remember { mutableStateOf<String?>(null) }
        LaunchedEffect(focus?.item?.id, moves, map) {
            val m = map ?: return@LaunchedEffect
            val f = focus ?: return@LaunchedEffect
            val s: PointF = m.projection.toScreenLocation(LatLng(f.lat, f.lon))
            val target = Offset(s.x, s.y)
            if (shownId != null && shownId != f.item.id) {
                shownId = f.item.id
                spot.animateTo(target, tween(SLIDE_MS))
            } else {
                shownId = f.item.id
                spot.snapTo(target)
            }
        }
        if (focus != null && map != null) {
            PhotoBubble(
                bubble,
                Modifier.offset { IntOffset((spot.value.x - bubblePx / 2).roundToInt(), (spot.value.y - bubblePx - tailPx - 10f).roundToInt()) }.popIn(),
            ) {
                FileThumbnail(item = focus.item, api = api, modifier = Modifier.fillMaxSize(), shapeRadius = 0.dp, iconSize = 22.dp)
            }
        }

        // Back and ⋮
        Row(Modifier.fillMaxWidth().statusBarsPadding().padding(12.dp), horizontalArrangement = Arrangement.SpaceBetween) {
            MapButton(Icons.AutoMirrored.Filled.ArrowBack, "Back", onClick = onBack)
            Box {
                MapButton(Icons.Filled.MoreVert, "Map options") { menu = true }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    listOf("satellite" to "Satellite", "map" to "Map").forEach { (key, label) ->
                        DropdownMenuItem(
                            text = { Text(label) },
                            leadingIcon = { Icon(Icons.Filled.Check, contentDescription = null, modifier = Modifier.size(18.dp).alpha(if (mapType == key) 1f else 0f)) },
                            onClick = {
                                menu = false
                                if (mapType != key) {
                                    mapType = key
                                    prefs.edit().putString(MAP_TYPE, key).apply()
                                    map?.setStyle(styleFor(key)) { style -> addLayers(style, all); styleReady++ }
                                }
                            },
                        )
                    }
                }
            }
        }

        // My location: asks once for the rough location, then flies there
        val fly = { loc: Location ->
            me = loc
            map?.animateCamera(CameraUpdateFactory.newLatLngZoom(LatLng(loc.latitude, loc.longitude), maxOf(map?.cameraPosition?.zoom ?: 0.0, 12.0)), 900)
        }
        val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (granted) lastLocation(context)?.let(fly)
        }
        val sheetDp = with(density) { sheet.value.toDp() }
        MapButton(
            Icons.Filled.MyLocation, "Show my location",
            modifier = Modifier.align(Alignment.BottomEnd).padding(end = 16.dp, bottom = sheetDp + 16.dp),
        ) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED) lastLocation(context)?.let(fly)
            else ask.launch(Manifest.permission.ACCESS_COARSE_LOCATION)
        }

        // The sheet
        val settle = spring<Float>(dampingRatio = 0.78f, stiffness = Spring.StiffnessMediumLow)
        // A fling goes on to the next height; a slow drag settles at the nearest
        val snap: (Float) -> Unit = { velocity ->
            val h = sheet.value
            val target = when {
                velocity < -1500 -> if (h < halfPx) halfPx else fullPx
                velocity > 1500 -> if (h > halfPx) halfPx else peekPx
                else -> listOf(peekPx, halfPx, fullPx).minByOrNull { abs(it - h) }!!
            }
            scope.launch { sheet.animateTo(target, settle) }
        }
        // A tap on the sheet's top opens it halfway, or closes it to its top line
        val toggle = { scope.launch { sheet.animateTo(if (sheet.value <= peekPx + 4) halfPx else peekPx, settle) } }
        Column(
            Modifier.align(Alignment.BottomCenter).fillMaxWidth().height(sheetDp)
                .clip(RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)).background(MaterialTheme.colorScheme.background),
        ) {
            Column(
                Modifier.fillMaxWidth()
                    .draggable(
                        orientation = Orientation.Vertical,
                        state = rememberDraggableState { dy -> scope.launch { sheet.snapTo((sheet.value - dy).coerceIn(peekPx, fullPx)) } },
                        onDragStarted = { dragging = true },
                        onDragStopped = { v -> dragging = false; snap(v) },
                    )
                    .clickable { toggle() },
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Box(Modifier.padding(top = 12.dp).width(36.dp).height(4.dp).clip(CircleShape).background(MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f)))
                val title = when {
                    !loaded -> "Loading your places…"
                    opened && focus != null -> PhotoPlaces.longDate(focus.takenAtMillis)
                    visible.isEmpty() -> "No photos in this area"
                    else -> PhotoPlaces.countLabel(visible.size)
                }
                Text(title, style = MaterialTheme.typography.titleLarge.copy(fontSize = 20.sp), modifier = Modifier.padding(top = 14.dp))
                val line = if (!(opened && focus != null) && visible.isNotEmpty()) PhotoPlaces.rangeLabel(visible) else ""
                if (line.isNotEmpty()) Text(line, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 2.dp))
                Box(Modifier.height(12.dp))
                HorizontalDivider()
            }
            when {
                failed != null && all.isEmpty() -> Text(failed!!, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(16.dp))
                loaded && visible.isEmpty() -> EmptyArea()
                opened -> {
                    if (reading > 0) Row(Modifier.padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                        CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
                        Text("Finding where %,d more photos were taken…".format(reading), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(start = 8.dp))
                    }
                    LazyVerticalGrid(
                        columns = GridCells.Fixed(3), state = grid,
                        horizontalArrangement = Arrangement.spacedBy(2.dp), verticalArrangement = Arrangement.spacedBy(2.dp),
                        modifier = Modifier.fillMaxSize(),
                    ) {
                        entries.forEachIndexed { i, entry ->
                            when (entry) {
                                is SheetEntry.Day -> item(key = "d$i", span = { GridItemSpan(maxLineSpan) }) {
                                    Text(
                                        dayLabel(entry.date), style = MaterialTheme.typography.bodyLarge,
                                        modifier = Modifier.padding(start = 16.dp, top = 20.dp, bottom = 12.dp),
                                    )
                                }
                                is SheetEntry.Photo -> item(key = entry.photo.item.id) {
                                    PlaceTile(entry.photo.item, api) {
                                        val items = visible.map { it.item }
                                        onOpenPhotos(items, items.indexOfFirst { it.id == entry.photo.item.id }.coerceAtLeast(0))
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private fun dayLabel(date: LocalDate?): String = Timeline.label(date)

@Composable
private fun MapButton(icon: androidx.compose.ui.graphics.vector.ImageVector, label: String, modifier: Modifier = Modifier, onClick: () -> Unit) {
    Box(
        modifier.size(48.dp).clip(CircleShape).background(Color.Black).clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) { Icon(icon, contentDescription = label, tint = BUTTON_TINT, modifier = Modifier.size(24.dp)) }
}

@Composable
private fun PlaceTile(item: FileItem, api: TeleStoreApi, onClick: () -> Unit) {
    Box(Modifier.fillMaxWidth().aspectRatio(1f).background(MaterialTheme.colorScheme.surfaceContainer).clickable(onClick = onClick)) {
        FileThumbnail(item = item, api = api, modifier = Modifier.fillMaxSize(), shapeRadius = 0.dp, iconSize = 24.dp)
        if (item.kind == FileKind.VIDEO) {
            Row(Modifier.align(Alignment.TopEnd).padding(6.dp), verticalAlignment = Alignment.CenterVertically) {
                PhotoHeadings.videoLength(item.duration?.let { (it * 1000).toLong() })?.let {
                    Text(it, color = Color.White, fontSize = 12.sp, modifier = Modifier.padding(end = 4.dp))
                }
                Icon(Icons.Filled.PlayCircleOutline, contentDescription = "Video", tint = Color.White, modifier = Modifier.size(20.dp))
            }
        }
    }
}

/** "No photos in this area": a map pin over its shadow, and "Zoom out to see photos". */
@Composable
private fun EmptyArea() {
    val pin = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f)
    val ground = MaterialTheme.colorScheme.surfaceContainerHigh
    val hole = MaterialTheme.colorScheme.background
    Column(Modifier.fillMaxWidth().padding(top = 24.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Canvas(Modifier.size(72.dp, 84.dp)) {
            val u = size.width / 72f
            drawOval(ground, topLeft = Offset(12 * u, 71 * u), size = androidx.compose.ui.geometry.Size(48 * u, 10 * u))
            val path = androidx.compose.ui.graphics.Path().apply {
                moveTo(36 * u, 66 * u)
                cubicTo(36 * u, 66 * u, 16 * u, 41 * u, 16 * u, 26 * u)
                cubicTo(16 * u, 15 * u, 25 * u, 6 * u, 36 * u, 6 * u)
                cubicTo(47 * u, 6 * u, 56 * u, 15 * u, 56 * u, 26 * u)
                cubicTo(56 * u, 41 * u, 36 * u, 66 * u, 36 * u, 66 * u)
                close()
            }
            drawPath(path, pin)
            drawCircle(hole, radius = 7 * u, center = Offset(36 * u, 26 * u))
            drawLine(Color(0xFFF4B400), Offset(50 * u, 12 * u), Offset(58 * u, 7 * u), strokeWidth = 3 * u)
        }
        Text("Zoom out to see photos", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center, modifier = Modifier.padding(top = 12.dp))
    }
}
