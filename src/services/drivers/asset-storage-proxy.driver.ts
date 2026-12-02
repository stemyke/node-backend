import {Readable, Writable} from "stream";
import {injectable} from "tsyringe";
import {ObjectId} from "bson";
import got from "got";
import {IAsset, IAssetDriver, IAssetUploadOpts, IAssetUploadStream} from "../../common-types";
import {Configuration} from "../configuration";
import {createFallbackReadable} from "./fallback-streams";

@injectable()
export class AssetStorageProxyDriver implements IAssetDriver {

    readonly baseUrl: string;
    readonly url: string;

    constructor(protected config: Configuration) {
        this.baseUrl = this.config.resolve("storageProxyUri");
        this.url = this.baseUrl + this.config.resolve("storageProxyBucket");
    }

    openUploadStream(_: string, opts: IAssetUploadOpts): IAssetUploadStream {
        const id = new ObjectId();
        const request = got.stream.put(this.getUrl(id, opts.extension), {headers: {
                'Content-Type': opts?.contentType || 'application/octet-stream'
            }});
        // The 'finish' event of the got request only means that the body has been flushed to the socket,
        // not that the storage proxy has stored the file. We wait for the response before signaling 'finish'.
        const response = new Promise<void>((resolve, reject) => {
            request.once('response', () => {
                // Drain the response body so the request can complete
                request.resume();
                resolve();
            });
            // Also emitted for non-2xx responses (HTTPError). Keep listening so later errors don't crash the process.
            request.on('error', reject);
        });
        let ending = false;
        const stream = new Writable({
            write: (chunk, encoding, cb) => {
                request.write(chunk, encoding, cb);
            },
            final: cb => {
                ending = true;
                request.end();
                response.then(() => {
                    stream.id = id;
                    stream.done = true;
                    cb();
                }, cb);
            },
            destroy: (err, cb) => {
                if (!request.destroyed) request.destroy(err || undefined);
                cb(err);
            }
        }) as IAssetUploadStream;
        stream.done = false;
        // Propagate request errors that happen while still writing (after final() the callback reports them)
        response.catch(err => {
            if (!ending && !stream.destroyed) stream.destroy(err);
        });
        return stream;
    }

    openDownloadStream(asset: IAsset): Readable {
        return createFallbackReadable(
            got.stream.get(this.getUrl(asset.streamId, asset.metadata.extension)),
            () => got.stream.get(this.getUrl(asset.streamId))
        );
    }

    async delete(asset: IAsset): Promise<void> {
        try {
            await got.delete(this.getUrl(asset.streamId, asset.metadata.extension));
        } catch (e) {
            await got.delete(this.getUrl(asset.streamId));
        }
    }

    protected getUrl(id: ObjectId, ext?: string): string {
        return !ext ? `${this.url}/${id.toHexString()}` : `${this.url}/${id.toHexString()}.${ext}`;
    }
}
