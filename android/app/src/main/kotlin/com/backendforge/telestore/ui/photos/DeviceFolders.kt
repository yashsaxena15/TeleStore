package com.backendforge.telestore.ui.photos

import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil3.compose.AsyncImage
import com.backendforge.telestore.backup.PhoneItem
import com.backendforge.telestore.backup.PhoneMedia
import com.backendforge.telestore.core.Timeline
import com.backendforge.telestore.data.PhotoSource
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.time.Instant
import java.time.ZoneId

/** A folder on this phone (Camera, WhatsApp Images, Screenshots…) with its photos, newest first. */
data class PhoneFolder(val id: String, val name: String, val items: List<PhoneItem>)

/** The phone's folders, Camera first, then the fullest (empty when TeleStore may not read photos). */
suspend fun loadPhoneFolders(context: Context): List<PhoneFolder> = withContext(Dispatchers.IO) {
    if (!PhoneMedia.canRead(context)) return@withContext emptyList()
    PhoneMedia.scan(context).groupBy { it.bucketId }
        .map { (id, items) -> PhoneFolder(id, items.first().bucket, items.sortedByDescending { it.takenAt }) }
        .sortedWith(compareByDescending<PhoneFolder> { it.name.equals("Camera", true) }.thenByDescending { it.items.size })
}

/** For the viewer: a phone folder's photos, shown from the phone. */
fun PhoneFolder.sources(): List<PhotoSource> =
    items.map { PhotoSource(item = null, localUri = it.uri, name = it.name, takenAtMillis = it.takenAt, video = it.video, backedUp = false) }

/** On this device, as in Google Photos: the phone's folders, each a cover with its name and count. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DeviceFoldersScreen(onBack: () -> Unit, onOpenFolder: (PhoneFolder) -> Unit) = PhotosTheme {
    val context = LocalContext.current
    var folders by remember { mutableStateOf<List<PhoneFolder>?>(null) }
    var allowed by remember { mutableStateOf(PhoneMedia.canRead(context)) }
    val ask = rememberPhotoAccessRequest { allowed = it }
    LaunchedEffect(allowed) { folders = loadPhoneFolders(context) }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            TopAppBar(
                title = { Text("On this device") },
                navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") } },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.background),
            )
        },
    ) { padding ->
        val list = folders
        when {
            !allowed -> Column(
                Modifier.fillMaxSize().padding(padding).padding(32.dp),
                verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Text("Allow TeleStore to see the photos and videos on this phone to show its folders here.", color = MaterialTheme.colorScheme.onSurfaceVariant)
                Button(onClick = ask, modifier = Modifier.padding(top = 16.dp)) { Text("Allow access") }
            }
            list == null -> Box(Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            list.isEmpty() -> Box(Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.Center) {
                Text("No photos or videos on this phone.", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            else -> LazyVerticalGrid(
                columns = GridCells.Fixed(2),
                modifier = Modifier.fillMaxSize().padding(padding),
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 24.dp),
                horizontalArrangement = Arrangement.spacedBy(16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                items(list, key = { it.id }) { folder ->
                    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).clickable { onOpenFolder(folder) }) {
                        AsyncImage(
                            model = folder.items.first().uri, contentDescription = null, contentScale = ContentScale.Crop,
                            modifier = Modifier.fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(24.dp))
                                .background(MaterialTheme.colorScheme.surfaceContainerHigh),
                        )
                        Text(folder.name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 8.dp, start = 4.dp))
                        Text(
                            "${folder.items.size} item${if (folder.items.size == 1) "" else "s"}",
                            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(start = 4.dp),
                        )
                    }
                }
            }
        }
    }
}

/** A grid row: a day's heading, or one photo (with its place in the folder, for the viewer). */
private sealed interface PhoneRow {
    data class Day(val key: String, val label: String) : PhoneRow
    data class Photo(val item: PhoneItem, val index: Int) : PhoneRow
}

/** One phone folder as a photo grid by day (like Favourites and Archive); a tap opens the viewer there. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PhoneFolderScreen(
    folderId: String,
    title: String,
    onBack: () -> Unit,
    onOpenPhotos: (List<PhotoSource>, Int) -> Unit,
) = PhotosTheme {
    val context = LocalContext.current
    var folder by remember { mutableStateOf<PhoneFolder?>(null) }
    var loaded by remember { mutableStateOf(false) }
    LaunchedEffect(folderId) {
        folder = loadPhoneFolders(context).firstOrNull { it.id == folderId }
        loaded = true
    }
    val rows = remember(folder) {
        val zone = ZoneId.systemDefault()
        folder?.items.orEmpty().withIndex()
            .groupBy { Instant.ofEpochMilli(it.value.takenAt).atZone(zone).toLocalDate() }
            .flatMap { (date, items) -> listOf<PhoneRow>(PhoneRow.Day("day-$date", Timeline.label(date))) + items.map { PhoneRow.Photo(it.value, it.index) } }
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text(title, maxLines = 1)
                        folder?.let {
                            Text("${it.items.size} item${if (it.items.size == 1) "" else "s"} · On this device", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                },
                navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") } },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.background),
            )
        },
    ) { padding ->
        val current = folder
        when {
            !loaded -> Box(Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            current == null -> Box(Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.Center) {
                Text("This folder is no longer on the phone.", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            else -> LazyVerticalGrid(
                columns = GridCells.Adaptive(minSize = 92.dp),
                modifier = Modifier.fillMaxSize().padding(padding),
                contentPadding = PaddingValues(bottom = 24.dp),
                horizontalArrangement = Arrangement.spacedBy(2.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                items(rows, key = { row -> if (row is PhoneRow.Photo) "p-${row.item.id}" else (row as PhoneRow.Day).key }, span = { row ->
                    GridItemSpan(if (row is PhoneRow.Day) maxLineSpan else 1)
                }) { row ->
                    when (row) {
                        is PhoneRow.Day -> Text(
                            row.label, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(start = 12.dp, top = 16.dp, bottom = 8.dp),
                        )
                        is PhoneRow.Photo -> Box(Modifier.aspectRatio(1f).clickable { onOpenPhotos(current.sources(), row.index) }) {
                            AsyncImage(model = row.item.uri, contentDescription = row.item.name, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
                            if (row.item.video) Icon(
                                Icons.Filled.PlayArrow, contentDescription = "Video", tint = Color.White,
                                modifier = Modifier.align(Alignment.TopEnd).padding(4.dp).size(18.dp).background(Color(0x66000000), CircleShape),
                            )
                        }
                    }
                }
            }
        }
    }
}
