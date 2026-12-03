package com.backendforge.telestore.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material3.AssistChip
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SuggestionChip
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.backendforge.telestore.core.FolderPaths

/** One action in the current folder's ▾ menu; [divider] draws a line above it. */
data class PathAction(val label: String, val icon: ImageVector, val divider: Boolean = false, val onClick: () -> Unit)

/**
 * A folder path that fits a phone's width, like Google Drive's: the first folder, a "…" chip with
 * the folders in between, then the last two. The current folder opens a ▾ menu of [actions].
 * Used by the Files screens and the folder picker. [crumbs] are (label, path) pairs, first to current.
 */
@Composable
fun PathBar(
    crumbs: List<Pair<String, String>>,
    onOpen: (path: String) -> Unit,
    modifier: Modifier = Modifier,
    actions: List<PathAction> = emptyList(),
) {
    val hidden = FolderPaths.hiddenCrumbs(crumbs.size)
    Row(
        modifier = modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        crumbs.forEachIndexed { index, (label, path) ->
            if (index in hidden) {
                if (index == hidden.first) {
                    Separator()
                    HiddenFolders(crumbs.slice(hidden), onOpen)
                }
                return@forEachIndexed
            }
            if (index > 0) Separator()
            if (index == crumbs.lastIndex) {
                // The current folder takes what room is left and shortens with "…"
                CurrentFolder(label, actions, Modifier.weight(1f, fill = false))
            } else {
                SuggestionChip(
                    onClick = { onOpen(path) },
                    label = { Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    modifier = Modifier.widthIn(max = 120.dp),
                )
            }
        }
    }
}

@Composable
private fun Separator() {
    Icon(
        Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null,
        tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(16.dp),
    )
}

/** "…": the folders between the first and the last two, in a menu. */
@Composable
private fun HiddenFolders(folders: List<Pair<String, String>>, onOpen: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        SuggestionChip(onClick = { open = true }, label = { Text("…") })
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            folders.forEachIndexed { depth, (label, path) ->
                DropdownMenuItem(
                    text = { Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    leadingIcon = { Icon(Icons.Default.Folder, contentDescription = null) },
                    onClick = { open = false; onOpen(path) },
                    modifier = Modifier.padding(start = (depth * 8).dp),
                )
            }
        }
    }
}

/** The folder that is open: its name, and a ▾ menu of what can be done here. */
@Composable
private fun CurrentFolder(label: String, actions: List<PathAction>, modifier: Modifier) {
    var open by remember { mutableStateOf(false) }
    Box(modifier) {
        AssistChip(
            onClick = { if (actions.isNotEmpty()) open = true },
            label = { Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.SemiBold) },
            trailingIcon = { if (actions.isNotEmpty()) Icon(Icons.Default.ArrowDropDown, contentDescription = "Actions for this folder") },
        )
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            actions.forEach { action ->
                if (action.divider) HorizontalDivider()
                DropdownMenuItem(
                    text = { Text(action.label) },
                    leadingIcon = { Icon(action.icon, contentDescription = null) },
                    onClick = { open = false; action.onClick() },
                )
            }
        }
    }
}
