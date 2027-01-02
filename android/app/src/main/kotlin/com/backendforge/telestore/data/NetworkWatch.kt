package com.backendforge.telestore.data

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** The network the phone uses now, and each change of it (Wi-Fi to 5G, another Wi-Fi, none). */
class NetworkWatch(context: Context) {
    enum class Kind { NONE, WIFI, MOBILE, OTHER }

    /** [id] tells two networks of the same kind apart. */
    data class Now(val id: Long, val kind: Kind) {
        val online: Boolean get() = kind != Kind.NONE
    }

    private val manager = context.getSystemService(ConnectivityManager::class.java)
    private val _now = MutableStateFlow(
        // If the phone won't say, the app acts as if it's online, as it did before
        runCatching {
            manager.activeNetwork?.let { Now(it.networkHandle, kindOf(manager.getNetworkCapabilities(it))) } ?: Now(0, Kind.NONE)
        }.getOrDefault(Now(0, Kind.OTHER)),
    )
    val now: StateFlow<Now> = _now.asStateFlow()

    init {
        runCatching {
            manager.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                // Comes right after a network is there, and again for small changes (signal): those don't count
                override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                    _now.value = Now(network.networkHandle, kindOf(capabilities))
                }

                override fun onLost(network: Network) {
                    _now.value = Now(0, Kind.NONE)
                }
            })
        }.onFailure { _now.value = Now(0, Kind.OTHER) }
    }

    private fun kindOf(capabilities: NetworkCapabilities?): Kind = when {
        capabilities == null -> Kind.OTHER
        capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> Kind.WIFI
        capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> Kind.MOBILE
        else -> Kind.OTHER
    }
}
