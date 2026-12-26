package com.cyberrage.meshvpn

import org.json.JSONArray
import org.json.JSONObject
import java.net.InetAddress
import java.net.ServerSocket

// The two engine configs: Xray JSON (VLESS + WS + TLS outbound and a local
// SOCKS5 inbound) plus the hev-socks5-tunnel YAML that feeds TUN packets to it.

const val TUN_IPV4_ADDRESS = "172.19.0.1"
const val TUN_IPV4_PREFIX = 30
const val TUN_IPV6_ADDRESS = "fc00::1"
const val TUN_IPV6_PREFIX = 126
const val TUN_MTU = 1500

fun dnsServerFor(setting: String): String =
    if (setting == "google") "8.8.8.8" else "1.1.1.1"

// I use IP DoH URLs so Xray does not have to resolve the resolver hostname
// while DNS is still starting. Both providers have the IP in their cert.
fun dohUrlFor(setting: String): String =
    if (setting == "google") "https://8.8.8.8/dns-query" else "https://1.1.1.1/dns-query"

fun fallbackTcpDnsFor(setting: String): String =
    if (setting == "google") "tcp://8.8.8.8:53" else "tcp://1.1.1.1:53"

// Local networks stay direct. Everything else on TCP goes through the tunnel.
private val PRIVATE_IPV4 = listOf(
    "0.0.0.0/8",
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.168.0.0/16",
)
private val PRIVATE_IPV6 = listOf("::1/128", "fc00::/7", "fe80::/10")

fun buildXrayConfig(
    node: MeshNode,
    socksPort: Int,
    dnsSetting: String,
    upstreamSocksPort: Int? = null,
): String {
    val root = JSONObject()
    root.put("log", JSONObject().put("loglevel", "warning"))
    root.put("stats", JSONObject())
    root.put(
        "policy",
        JSONObject().put(
            "system",
            JSONObject()
                .put("statsOutboundUplink", true)
                .put("statsOutboundDownlink", true),
        ),
    )

    // Port 53 from the SOCKS inbound goes to the Xray DNS module. Its own
    // lookups are tagged "dns" so the rule below sends them through the relay
    // instead of leaking locally. IPv4 only: Aether is IPv4-only and Iranian
    // mobile networks often drop IPv6, so AAAA answers made apps hang.
    val dnsServers = JSONArray().put(dohUrlFor(dnsSetting)).put(fallbackTcpDnsFor(dnsSetting))
    root.put(
        "dns",
        JSONObject()
            .put("tag", "dns")
            .put("queryStrategy", "UseIPv4")
            .put("servers", dnsServers),
    )

    val socksInbound = JSONObject()
        .put("tag", "socks-in")
        .put("listen", "127.0.0.1")
        .put("port", socksPort)
        .put("protocol", "socks")
        .put("settings", JSONObject().put("auth", "noauth").put("udp", true))
    root.put("inbounds", JSONArray().put(socksInbound))

    // WARP goes through the local Aether SOCKS listener instead of a relay.
    // I keep dns, stats and routing the same so traffic accounting on the
    // "proxy" tag works either way.
    val useUpstream = node.kind == "warp" || upstreamSocksPort != null
    val proxyOutbound = if (useUpstream) {
        val upstreamPort = upstreamSocksPort ?: 1080
        val server = JSONObject()
            .put("address", "127.0.0.1")
            .put("port", upstreamPort)
        JSONObject()
            .put("tag", "proxy")
            .put("protocol", "socks")
            .put(
                "settings",
                JSONObject()
                    .put("address", "127.0.0.1")
                    .put("port", upstreamPort)
                    .put("servers", JSONArray().put(server)),
            )
    } else {
        val wsHost = node.host.ifEmpty { node.sni.ifEmpty { node.address } }
        val serverName = node.sni.ifEmpty { node.address }
        val wsSettings = JSONObject()
            .put("path", node.path)
            .put("host", wsHost)
        val tlsSettings = JSONObject()
            .put("serverName", serverName)
            .put("fingerprint", node.fingerprint.ifEmpty { "chrome" })
            .put("alpn", JSONArray().put("http/1.1"))
        val streamSettings = JSONObject()
            .put("network", "ws")
            .put("security", "tls")
            .put("wsSettings", wsSettings)
            .put("tlsSettings", tlsSettings)

        JSONObject()
            .put("tag", "proxy")
            .put("protocol", "vless")
            .put(
                "settings",
                JSONObject()
                    .put("address", node.address)
                    .put("port", node.port)
                    .put("id", node.uuid)
                    .put("encryption", "none")
                    .put("level", 0),
            )
            .put("streamSettings", streamSettings)
    }
    val directOutbound = JSONObject()
        .put("tag", "direct")
        .put("protocol", "freedom")
        .put("settings", JSONObject())
    val dnsOutbound = JSONObject()
        .put("tag", "dns-out")
        .put("protocol", "dns")
        .put("settings", JSONObject())
    val blockOutbound = JSONObject()
        .put("tag", "block")
        .put("protocol", "blackhole")
        .put("settings", JSONObject())
    root.put(
        "outbounds",
        JSONArray().put(proxyOutbound).put(directOutbound).put(dnsOutbound).put(blockOutbound),
    )

    val rules = JSONArray()
    // DNS queries arriving on the SOCKS inbound go to the DNS module.
    rules.put(
        JSONObject()
            .put("type", "field")
            .put("inboundTag", JSONArray().put("socks-in"))
            .put("port", "53")
            .put("outboundTag", "dns-out"),
    )
    // The DNS module's own upstream lookups go through the relay.
    rules.put(
        JSONObject()
            .put("type", "field")
            .put("inboundTag", JSONArray().put("dns"))
            .put("outboundTag", "proxy"),
    )
    // Local networks stay direct.
    val privateIps = JSONArray()
    for (cidr in PRIVATE_IPV4 + PRIVATE_IPV6) privateIps.put(cidr)
    rules.put(
        JSONObject()
            .put("type", "field")
            .put("ip", privateIps)
            .put("outboundTag", "direct"),
    )
    // WARP is IPv4-only on purpose (-4). Global IPv6 literals would just hang
    // or fail inside Aether, so I reject them right away and let apps retry IPv4.
    if (node.kind == "warp") {
        rules.put(
            JSONObject()
                .put("type", "field")
                .put("ip", JSONArray().put("::/0"))
                .put("outboundTag", "block"),
        )
    }
    // The relay carries TCP only, so remaining UDP fails fast instead of
    // hanging. Aether handles UDP (QUIC, calls), so WARP sends it to proxy.
    if (node.kind != "warp") {
        rules.put(
            JSONObject()
                .put("type", "field")
                .put("network", "udp")
                .put("outboundTag", "block"),
        )
    }
    rules.put(
        JSONObject()
            .put("type", "field")
            .put("network", "tcp,udp")
            .put("outboundTag", "proxy"),
    )
    root.put(
        "routing",
        JSONObject()
            .put("domainStrategy", "AsIs")
            .put("rules", rules),
    )
    return root.toString()
}

fun buildHevConfig(socksPort: Int): String = buildString {
    appendLine("tunnel:")
    appendLine("  mtu: $TUN_MTU")
    appendLine("  ipv4: $TUN_IPV4_ADDRESS")
    appendLine("  ipv6: '$TUN_IPV6_ADDRESS'")
    appendLine("socks5:")
    appendLine("  port: $socksPort")
    appendLine("  address: 127.0.0.1")
    appendLine("  udp: 'udp'")
    appendLine("misc:")
    appendLine("  tcp-read-write-timeout: 300000")
    appendLine("  udp-read-write-timeout: 60000")
    appendLine("  log-level: warn")
}

fun findFreeLoopbackPort(): Int {
    ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { socket ->
        return socket.localPort
    }
}
