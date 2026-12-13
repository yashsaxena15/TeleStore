package com.backendforge.telestore.ui.photos

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.PhoneAndroid
import androidx.compose.material.icons.outlined.PhotoAlbum
import androidx.compose.material.icons.outlined.Place
import androidx.compose.material.icons.outlined.PlayCircleOutline
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.StarOutline
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import coil3.compose.AsyncImage
import com.backendforge.telestore.core.BusySpot
import com.backendforge.telestore.core.FileItem
import com.backendforge.telestore.core.PhotoPlaces
import com.backendforge.telestore.core.PhotoLibrary
import com.backendforge.telestore.core.PhotoCollection
import com.backendforge.telestore.core.TeleStoreApi
import com.backendforge.telestore.data.AppContainer
import com.backendforge.telestore.ui.components.FileThumbnail
import com.backendforge.telestore.ui.photos.places.StillMap
import kotlinx.coroutines.CancellationException

/** An album or a phone folder, with its newest photo; [ref] opens it (PhotoLibrary.albumRef / phoneFolderRef). */
private data class AlbumTile(val ref: String, val name: String, val count: Int, val cover: FileItem?, val fromPhone: Boolean)

/** Your albums, then the phone folders photos were backed up from; null when they couldn't be loaded. */
private suspend fun loadAlbums(api: TeleStoreApi): List<AlbumTile>? = try {
    val all = api.photoAlbums()
    all.albums.map { AlbumTile(PhotoLibrary.albumRef(it.id), it.name, it.count, it.cover, fromPhone = false) } +
        all.folders.map { AlbumTile(PhotoLibrary.phoneFolderRef(it.name), it.name, it.count, it.cover, fromPhone = true) }
} catch (e: CancellationException) {
    throw e
} catch (_: Exception) {
    null
}

/**
 * Collections, as in Google Photos: Favourites and Trash; Albums and On this device as covers;
 * then Videos, Recently added, Archive and the Locked folder.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CollectionsScreen(
    container: AppContainer,
    /** Favourites, Trash, Videos, Recently added or Archive as photos ([path]: the backup folder, for Videos and Recently added). */
    onOpenCollection: (collection: PhotoCollection, path: String?, title: String) -> Unit,
    onOpenAlbums: () -> Unit,
    onOpenDevice: () -> Unit,
    onOpenLocked: () -> Unit,
    onOpenPlaces: () -> Unit,
) {
    val settings by container.backup.settings.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val api = container.api()
    var albums by remember { mutableStateOf<List<AlbumTile>>(emptyList()) }
    var phone by remember { mutableStateOf<List<PhoneFolder>>(emptyList()) }
    LaunchedEffect(Unit) { albums = loadAlbums(api).orEmpty() }
    LaunchedEffect(Unit) { phone = loadPhoneFolders(context) }
    // Places: the busiest spot and its newest photo, for the card's small map
    var places by remember { mutableStateOf<Pair<BusySpot?, Int>?>(null) }
    LaunchedEffect(Unit) {
        places = try {
            val all = PhotoPlaces.placed(api.photoPlaces())
            PhotoPlaces.busiest(all) to all.size
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null to 0
        }
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            TopAppBar(
                title = { Text("Collections") },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.background),
            )
        },
    ) { padding ->
        LazyColumn(
            Modifier.fillMaxSize().padding(padding),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            item {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Pill(Icons.Outlined.StarOutline, "Favourites", Modifier.weight(1f)) { onOpenCollection(PhotoCollection.FAVORITES, null, "Favourites") }
                    Pill(Icons.Outlined.Delete, "Trash", Modifier.weight(1f)) { onOpenCollection(PhotoCollection.TRASH, null, "Trash") }
                }
            }
            item {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    CollageCard("Albums", Icons.Outlined.PhotoAlbum, Modifier.weight(1f), onOpenAlbums, albums.mapNotNull { it.cover }.take(4).map<FileItem, @Composable () -> Unit> { cover ->
                        { FileThumbnail(item = cover, api = api, modifier = Modifier.fillMaxSize(), shapeRadius = 0.dp, iconSize = 20.dp) }
                    })
                    CollageCard("On this device", Icons.Outlined.PhoneAndroid, Modifier.weight(1f), onOpenDevice, phone.take(4).map<PhoneFolder, @Composable () -> Unit> { folder ->
                        { AsyncImage(model = folder.items.first().uri, contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize()) }
                    })
                }
            }
            item {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    PlacesCard(places?.first, api, Modifier.weight(1f), loading = places == null, onClick = onOpenPlaces)
                    Box(Modifier.weight(1f))
                }
            }
            item {
                Column(Modifier.padding(top = 8.dp)) {
                    ListRow(Icons.Outlined.PlayCircleOutline, "Videos") { onOpenCollection(PhotoCollection.VIDEOS, settings.destination, "Videos") }
                    HorizontalDivider()
                    ListRow(Icons.Outlined.Schedule, "Recently added") { onOpenCollection(PhotoCollection.RECENT, settings.destination, "Recently added") }
                    HorizontalDivider()
                    ListRow(Icons.Outlined.Archive, "Archive") { onOpenCollection(PhotoCollection.ARCHIVE, null, "Archive") }
                    HorizontalDivider()
                    ListRow(Icons.Outlined.Lock, "Locked", onOpenLocked)
                }
            }
        }
    }
}

/** Places: a small dark map at the busiest spot with its newest photo in a bubble (a pin until there are places). */
@Composable
private fun PlacesCard(spot: BusySpot?, api: TeleStoreApi, modifier: Modifier, loading: Boolean, onClick: () -> Unit) {
    Column(modifier.clip(RoundedCornerShape(24.dp)).clickable(onClick = onClick)) {
        val shape = RoundedCornerShape(24.dp)
        if (spot != null) {
            StillMap(spot.lat, spot.lon, zoom = 10.0, modifier = Modifier.fillMaxWidth().aspectRatio(1f).clip(shape), bubble = 56.dp) {
                FileThumbnail(item = spot.newest.item, api = api, modifier = Modifier.fillMaxSize(), shapeRadius = 0.dp, iconSize = 20.dp)
            }
        } else {
            Box(Modifier.fillMaxWidth().aspectRatio(1f).clip(shape).background(MaterialTheme.colorScheme.surfaceContainer), contentAlignment = Alignment.Center) {
                if (loading) CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
                else Icon(Icons.Outlined.Place, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(40.dp))
            }
        }
        Text("Places", style = MaterialTheme.typography.bodyLarge, modifier = Modifier.padding(top = 10.dp, start = 4.dp, bottom = 4.dp))
    }
}

/** Favourites or Trash: an icon in a circle and the name, on a grey pill. */
@Composable
private fun Pill(icon: ImageVector, label: String, modifier: Modifier, onClick: () -> Unit) {
    Row(
        modifier.clip(RoundedCornerShape(32.dp)).background(MaterialTheme.colorScheme.surfaceContainer).clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(40.dp).clip(CircleShape).background(MaterialTheme.colorScheme.surfaceContainerHighest), contentAlignment = Alignment.Center) {
            Icon(icon, contentDescription = null, modifier = Modifier.size(22.dp))
        }
        Text(label, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.padding(start = 14.dp))
    }
}

/** Albums or On this device: four covers in a rounded square (an icon until there are some), the name under it. */
@Composable
private fun CollageCard(name: String, icon: ImageVector, modifier: Modifier, onClick: () -> Unit, covers: List<@Composable () -> Unit>) {
    Column(modifier.clip(RoundedCornerShape(24.dp)).clickable(onClick = onClick)) {
        Box(
            Modifier.fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(24.dp)).background(MaterialTheme.colorScheme.surfaceContainer).padding(8.dp),
            contentAlignment = Alignment.Center,
        ) {
            if (covers.isEmpty()) Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(40.dp))
            else Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                listOf(0, 2).forEach { first ->
                    Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        listOf(first, first + 1).forEach { i ->
                            Box(Modifier.weight(1f).fillMaxSize().clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.surfaceContainerHigh)) {
                                covers.getOrNull(i)?.invoke()
                            }
                        }
                    }
                }
            }
        }
        Text(name, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.padding(top = 10.dp, start = 4.dp, bottom = 4.dp))
    }
}

/** Videos, Recently added, Archive, Locked: an icon and a name in a list. */
@Composable
private fun ListRow(icon: ImageVector, label: String, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).clickable(onClick = onClick).padding(horizontal = 8.dp, vertical = 18.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, contentDescription = null, modifier = Modifier.size(26.dp))
        Text(label, style = MaterialTheme.typography.bodyLarge.copy(fontSize = 18.sp), modifier = Modifier.padding(start = 24.dp))
    }
}

/**
 * Albums: your albums, then "From your phone" (the phone folders photos were backed up from, which
 * fill themselves), each with its newest photo. A photo can be in many albums.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AlbumsScreen(
    container: AppContainer,
    onBack: () -> Unit,
    /** [path]: PhotoLibrary.albumRef or phoneFolderRef. */
    onOpenAlbum: (path: String, name: String) -> Unit,
) = PhotosTheme {
    val api = container.api()
    var albums by remember { mutableStateOf<List<AlbumTile>?>(null) }
    var failed by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        val loaded = loadAlbums(api)
        failed = loaded == null
        albums = loaded.orEmpty()
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            TopAppBar(
                title = { Text("Albums") },
                navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") } },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.background),
            )
        },
    ) { padding ->
        val list = albums
        when {
            list == null -> Box(Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            list.isEmpty() -> Box(Modifier.fillMaxSize().padding(padding).padding(32.dp), contentAlignment = Alignment.Center) {
                Text(
                    if (failed) "Couldn't load your albums. Check your connection and try again."
                    else "No albums yet. Make one with + on Photos, or select photos and tap Add to album.",
                    style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            else -> LazyVerticalGrid(
                columns = GridCells.Fixed(2),
                modifier = Modifier.fillMaxSize().padding(padding),
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 24.dp),
                horizontalArrangement = Arrangement.spacedBy(16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                val mine = list.filter { !it.fromPhone }
                val phone = list.filter { it.fromPhone }
                items(mine, key = { it.ref }) { album -> AlbumGridTile(album, api) { onOpenAlbum(album.ref, album.name) } }
                if (phone.isNotEmpty()) {
                    item(span = { GridItemSpan(maxLineSpan) }, key = "from-phone") {
                        Text("From your phone", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 12.dp, start = 4.dp))
                    }
                    items(phone, key = { it.ref }) { folder -> AlbumGridTile(folder, api) { onOpenAlbum(folder.ref, folder.name) } }
                }
            }
        }
    }
}

@Composable
private fun AlbumGridTile(album: AlbumTile, api: TeleStoreApi, onClick: () -> Unit) {
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).clickable(onClick = onClick)) {
        Box(
            Modifier.fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(24.dp)).background(MaterialTheme.colorScheme.surfaceContainerHigh),
            contentAlignment = Alignment.Center,
        ) {
            if (album.cover != null) FileThumbnail(item = album.cover, api = api, modifier = Modifier.fillMaxSize(), shapeRadius = 24.dp, iconSize = 30.dp)
            else Icon(Icons.Outlined.PhotoAlbum, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(36.dp))
        }
        Text(album.name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 8.dp, start = 4.dp))
        Text(
            if (album.count == 1) "1 item" else "${album.count} items",
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(start = 4.dp),
        )
    }
}
