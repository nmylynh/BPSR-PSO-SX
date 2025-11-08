import cap from 'cap';
import zlib from 'zlib';
import logger from './Logger.js';
import userDataManager from './UserDataManager.js';

import { PacketProcessor } from './PacketProcessor.js';
import { Lock } from '../models/Lock.js';
import { Readable } from 'stream';
import { findDefaultNetworkDevice } from './NetInterfaceService.js';

const Cap = cap.Cap;
const decoders = cap.decoders;
const PROTOCOL = decoders.PROTOCOL;

/** ───────────────────────── helpers ───────────────────────── */

const flowKey = (srcaddr, srcport, dstaddr, dstport) => `${srcaddr}:${srcport}->${dstaddr}:${dstport}`;
const reverseFlowKey = (k) => {
    const [a, b] = k.split('->');
    const [src, sp] = a.split(':');
    const [dst, dp] = b.split(':');
    return `${dst}:${dp}->${src}:${sp}`;
};

const isSceneIdentifyPayload = (buf) => {
    try {
        // original heuristic(s) from your code
        if (buf?.length > 10 && buf[4] === 0) {
            const data = buf.subarray(10);
            if (!data.length) return false;
            const stream = Readable.from(data, { objectMode: false });

            while (true) {
                const len_buf = stream.read(4);
                if (!len_buf) break;

                const packetLength = len_buf.readUInt32BE();
                if (packetLength > 0x100000 || packetLength < 4) break;

                const data1 = stream.read(packetLength - 4);
                if (!data1) break;

                const signature = Buffer.from([0x00, 0x63, 0x33, 0x53, 0x42, 0x00]); // c3SB??
                if (Buffer.compare(data1.subarray(5, 5 + signature.length), signature) === 0) {
                    return true;
                }
            }
        }
        if (buf?.length === 0x62) {
            const signature = Buffer.from([
                0x00,0x00,0x00,0x62,0x00,0x03,0x00,0x00,0x00,0x01,0x00,0x11,0x45,0x14,
                0x00,0x00,0x00,0x00,0x0a,0x4e,0x08,0x01,0x22,0x24
            ]);
            if (
                Buffer.compare(buf.subarray(0, 10), signature.subarray(0, 10)) === 0 &&
                Buffer.compare(buf.subarray(14, 14 + 6), signature.subarray(14, 14 + 6)) === 0
            ) {
                return true;
            }
        }
    } catch(_) {}
    return false;
};

/** ───────────────────────── per-flow state ───────────────────────── */
class Flow {
    constructor(key) {
        this.key = key;                 // "src:sp->dst:dp"
        this.isScene = false;           // scene server detected
        this._data = Buffer.alloc(0);   // reassembly payload
        this.nextSeq = -1;              // next TCP seq
        this.cache = new Map();         // seq -> Buffer
        this.lastTime = 0;              // activity ts
        this.lock = new Lock();
        this.processor = new PacketProcessor();
    }
    clearTcp() {
        this._data = Buffer.alloc(0);
        this.nextSeq = -1;
        this.cache.clear();
        this.lastTime = 0;
    }
}

/** ───────────────────────── main class ───────────────────────── */
export class PacketInterceptor {
    static start(server, port, resolve, reject) {
        server.listen(port, async () => {
            const devices = cap.deviceList();
            let num;

            console.log('Auto detecting default network interface...');
            const device_num = await findDefaultNetworkDevice(devices);
            if (device_num !== null && device_num !== undefined) {
                num = device_num;
                console.log(`Using network interface: ${num} - ${devices[num].description}`);
            } else {
                return reject(new Error('Default network interface not found!'));
            }

            if (!zlib.zstdDecompressSync) {
                const errorMsg = 'zstdDecompressSync is not available! Please update your Node.js!';
                logger.error(errorMsg);
                return reject(new Error(errorMsg));
            }

            const url = `http://localhost:${port}`;
            logger.info(`Web Server started at ${url}`);
            logger.info('WebSocket Server started');

            logger.info('Welcome!');
            logger.info('Attempting to find the game server, please wait!');

            // ── NEW: multi-flow state ───────────────────────────────
            /** @type {Map<string, Flow>} */
            const flows = new Map();

            const FRAGMENT_TIMEOUT = 30000;
            const fragmentIpCache = new Map();

            const getTCPPayloadOrFragment = (frameBuffer, ethOffset) => {
                const ipPacket = decoders.IPV4(frameBuffer, ethOffset);
                const ipId = ipPacket.info.id;
                const isFragment = (ipPacket.info.flags & 0x1) !== 0;
                const _key = `${ipId}-${ipPacket.info.srcaddr}-${ipPacket.info.dstaddr}-${ipPacket.info.protocol}`;
                const now = Date.now();

                if (isFragment || ipPacket.info.fragoffset > 0) {
                    if (!fragmentIpCache.has(_key)) {
                        fragmentIpCache.set(_key, { fragments: [], timestamp: now });
                    }
                    const cacheEntry = fragmentIpCache.get(_key);
                    cacheEntry.fragments.push(Buffer.from(frameBuffer.subarray(ethOffset)));
                    cacheEntry.timestamp = now;

                    if (isFragment) return null;

                    const { fragments } = cacheEntry;
                    if (!fragments) {
                        logger.error(`Can't find fragments for ${_key}`);
                        return null;
                    }

                    let totalLength = 0;
                    const fragmentData = [];
                    for (const buffer of fragments) {
                        const ip = decoders.IPV4(buffer);
                        const fragmentOffset = ip.info.fragoffset * 8;
                        const payloadLength = ip.info.totallen - ip.hdrlen;
                        const payload = Buffer.from(buffer.subarray(ip.offset, ip.offset + payloadLength));
                        fragmentData.push({ offset: fragmentOffset, payload });
                        const endOffset = fragmentOffset + payloadLength;
                        if (endOffset > totalLength) totalLength = endOffset;
                    }

                    const fullPayload = Buffer.alloc(totalLength);
                    for (const fragment of fragmentData) {
                        fragment.payload.copy(fullPayload, fragment.offset);
                    }
                    fragmentIpCache.delete(_key);
                    return fullPayload;
                }
                return Buffer.from(
                    frameBuffer.subarray(ipPacket.offset, ipPacket.offset + (ipPacket.info.totallen - ipPacket.hdrlen))
                );
            };

            const c = new Cap();
            const device = devices[num].name;
            const filter = 'ip and tcp';
            const bufSize = 10 * 1024 * 1024;
            const buffer = Buffer.alloc(65535);
            const linkType = c.open(device, filter, bufSize, buffer);
            if (linkType !== 'ETHERNET') {
                logger.error('The device seems to be WRONG! Please check the device! Device type: ' + linkType);
            }
            c.setMinBytes && c.setMinBytes(0);

            const eth_queue = [];
            c.on('packet', (nbytes) => {
                eth_queue.push(Buffer.from(buffer.subarray(0, nbytes)));
            });

            const processEthPacket = async (frameBuffer) => {
                const ethPacket = decoders.Ethernet(frameBuffer);
                if (ethPacket.info.type !== PROTOCOL.ETHERNET.IPV4) return;

                const tcpBuffer = getTCPPayloadOrFragment(frameBuffer, ethPacket.offset);
                if (tcpBuffer === null) return;

                const ipPacket = decoders.IPV4(frameBuffer, ethPacket.offset);
                const { srcaddr, dstaddr } = ipPacket.info;

                const tcpPacket = decoders.TCP(tcpBuffer);
                const buf = Buffer.from(tcpBuffer.subarray(tcpPacket.hdrlen));
                const { srcport, dstport } = tcpPacket.info;

                // flow identification
                const key = flowKey(srcaddr, srcport, dstaddr, dstport);
                const rev = reverseFlowKey(key);

                // get/create flow
                let f = flows.get(key) || flows.get(rev);
                if (!f) {
                    f = new Flow(key);
                    flows.set(key, f);
                }

                await f.lock.acquire();
                try {
                    // Try to detect scene server for this flow (once)
                    if (!f.isScene) {
                        try {
                            if (isSceneIdentifyPayload(buf)) {
                                f.isScene = true;
                                f.clearTcp();
                                f.nextSeq = (tcpPacket.info.seqno + buf.length) >>> 0;
                                logger.info(`Got Scene Server Address: ${srcaddr}:${srcport} -> ${dstaddr}:${dstport} (flow ${key})`);
                            }
                        } catch (e) {
                            // ignore identification errors
                        }
                    }

                    // If we haven't established seq yet but the buffer looks framed, set nextSeq baseline
                    if (f.nextSeq === -1) {
                        if (buf.length > 4 && buf.readUInt32BE() < 0x0fffff) {
                            f.nextSeq = tcpPacket.info.seqno;
                        } else {
                            // not obviously framed; keep waiting for next
                        }
                    }

                    // Reassembly for this flow
                    if (f.nextSeq - tcpPacket.info.seqno <= 0 || f.nextSeq === -1) {
                        f.cache.set(tcpPacket.info.seqno, buf);
                    }

                    while (f.cache.has(f.nextSeq)) {
                        const seq = f.nextSeq;
                        const cachedTcpData = f.cache.get(seq);
                        f._data = f._data.length === 0 ? cachedTcpData : Buffer.concat([f._data, cachedTcpData]);
                        f.nextSeq = (seq + cachedTcpData.length) >>> 0;
                        f.cache.delete(seq);
                        f.lastTime = Date.now();
                    }

                    // Frame extraction for this flow
                    while (f._data.length > 4) {
                        const packetSize = f._data.readUInt32BE();
                        if (f._data.length < packetSize) break;
                        if (packetSize > 0x0fffff) {
                            logger.error(
                                `Invalid Length!! ${f._data.length},${packetSize},${f._data.toString('hex')},${f.nextSeq}`
                            );
                            f._data = Buffer.alloc(0);
                            break;
                        }
                        if (f._data.length >= packetSize) {
                            const packet = f._data.subarray(0, packetSize);
                            f._data = f._data.subarray(packetSize);
                            // Each flow has its own PacketProcessor
                            try {
                                f.processor.processPacket(packet);
                            } catch (e) {
                                logger.warn(`[Flow ${key}] processor error: ${e?.message}`);
                            }
                        }
                    }
                } finally {
                    f.lock.release();
                }
            };

            (async () => {
                while (true) {
                    if (eth_queue.length) {
                        const pkt = eth_queue.shift();
                        await processEthPacket(pkt);
                    } else {
                        await new Promise((r) => setTimeout(r, 1));
                    }
                }
            })();

            // housekeeping: trim stale fragment caches + stale flows
            setInterval(() => {
                const now = Date.now();
                let clearedFragments = 0;
                fragmentIpCache.forEach((cacheEntry, key) => {
                    if (now - cacheEntry.timestamp > FRAGMENT_TIMEOUT) {
                        fragmentIpCache.delete(key);
                        clearedFragments++;
                    }
                });
                if (clearedFragments > 0) {
                    logger.debug(`Cleared ${clearedFragments} expired IP fragment caches`);
                }

                // Drop flows that went quiet
                for (const [k, f] of flows.entries()) {
                    if (f.lastTime && now - f.lastTime > FRAGMENT_TIMEOUT) {
                        logger.warn(`Flow stale: ${k} — dropping reassembly state`);
                        flows.delete(k);
                    }
                }
            }, 10000);

            resolve(url);
        });
    }
}
