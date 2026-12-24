// What the devices of the home network say by themselves, heard between the scans. A phone rarely answers
// a question asked to it alone, but it speaks to the whole network at two moments: when it joins, it asks
// the box for an address and gives its name (DHCP), and Apple devices, speakers and TVs announce
// themselves (mDNS). HubStation only listens to both, and asks the network one mDNS question per scan.
//
// Nothing is answered: HubStation is neither a DHCP server nor an mDNS responder.
const dgram = require('node:dgram');
const parts = require('./netparts');

const MDNS_GROUP = '224.0.0.251';
const MDNS_PORT = 5353;
const DHCP_PORT = 67; // Where devices send their requests, to every machine of the network.

class Listener {
  /** `onHeard({ ip } or { mac }, ...)` gets what a device said: { name, friendly, model, services }. */
  constructor({ onHeard, socket = (options) => dgram.createSocket(options) }) {
    Object.assign(this, { onHeard, socket });
    this.mdns = null;
    this.dhcp = null;
    this.joined = '';
  }

  start() {
    // Both ports are shared with Windows' own services (reuseAddr). One that cannot be opened is only
    // one source of names less.
    this.mdns = this.open(MDNS_PORT, (packet, from) => this.fromMdns(packet, from.address));
    this.dhcp = this.open(DHCP_PORT, (packet) => this.fromDhcp(packet));
  }

  open(port, onMessage) {
    const socket = this.socket({ type: 'udp4', reuseAddr: true });
    socket.on('error', (error) => console.error(`Cannot listen on UDP ${port}:`, error.message));
    socket.on('message', onMessage);
    socket.bind(port);
    return socket;
  }

  fromMdns(packet, ip) {
    const said = parts.mdnsSaid(packet, ip);
    if (said) this.onHeard({ ip, ...said });
  }

  fromDhcp(packet) {
    const said = parts.parseDhcp(packet);
    if (said) this.onHeard(said);
  }

  /** Asks the whole network who offers what, from the PC's `address` there: the answers come to `fromMdns`. */
  ask(address) {
    if (!this.mdns) return;
    try {
      if (this.joined !== address) {
        this.mdns.addMembership(MDNS_GROUP, address);
        this.mdns.setMulticastInterface(address);
        this.joined = address;
      }
      this.mdns.send(parts.servicesQuery(0, { toAll: true }), MDNS_PORT, MDNS_GROUP, () => {});
    } catch (error) {
      // Already a member after an address that came back, or the network is just gone: asked again next scan.
      if (error.code === 'EADDRINUSE') this.joined = address;
      else console.error('Cannot ask the network by mDNS:', error.message);
    }
  }

  stop() {
    for (const socket of [this.mdns, this.dhcp]) {
      try {
        socket?.close();
      } catch {
        // Never opened.
      }
    }
    this.mdns = null;
    this.dhcp = null;
    this.joined = '';
  }
}

module.exports = { Listener };
