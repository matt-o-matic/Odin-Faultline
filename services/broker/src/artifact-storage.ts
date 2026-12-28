import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

export interface StoredArtifact {
  objectKey: string;
  byteLength: number;
  sha256: string;
}

export interface ArtifactStorage {
  put(organizationId: string, content: Uint8Array, contentType: string): Promise<StoredArtifact>;
  get(objectKey: string): Promise<Uint8Array>;
  delete(objectKey: string): Promise<void>;
}

export function createArtifactStorage(projectRoot: string): ArtifactStorage {
  const bucket = process.env.FAULTLINE_OBJECT_BUCKET?.trim();
  if (bucket) return new S3ArtifactStorage(bucket);
  return new LocalArtifactStorage(resolve(projectRoot, process.env.FAULTLINE_ARTIFACT_DIR ?? "./data/artifacts"));
}

export class LocalArtifactStorage implements ArtifactStorage {
  constructor(private readonly root: string) {}

  async put(organizationId: string, content: Uint8Array, _contentType: string): Promise<StoredArtifact> {
    const objectKey = `${safeSegment(organizationId)}/${new Date().toISOString().slice(0, 10)}/${randomUUID()}`;
    const target = this.target(objectKey);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, { mode: 0o600 });
    return { objectKey, byteLength: content.byteLength, sha256: digest(content) };
  }

  async get(objectKey: string): Promise<Uint8Array> {
    return readFile(this.target(objectKey));
  }

  async delete(objectKey: string): Promise<void> {
    await rm(this.target(objectKey), { force: true });
  }

  private target(objectKey: string): string {
    const target = resolve(this.root, objectKey.replace(/\//g, sep));
    const fromRoot = relative(resolve(this.root), target);
    if (!fromRoot || fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
      throw new Error("Artifact object key escapes the configured storage root.");
    }
    return target;
  }
}

export class S3ArtifactStorage implements ArtifactStorage {
  private readonly client = new S3Client({
    region: process.env.AWS_REGION ?? "us-east-1",
    endpoint: process.env.FAULTLINE_OBJECT_ENDPOINT,
    forcePathStyle: process.env.FAULTLINE_OBJECT_FORCE_PATH_STYLE === "true",
  });

  constructor(private readonly bucket: string) {}

  async put(organizationId: string, content: Uint8Array, contentType: string): Promise<StoredArtifact> {
    const objectKey = `${safeSegment(organizationId)}/${new Date().toISOString().slice(0, 10)}/${randomUUID()}`;
    const sha256 = digest(content);
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: objectKey,
      Body: content,
      ContentType: contentType,
      ChecksumSHA256: Buffer.from(sha256, "hex").toString("base64"),
    }));
    return { objectKey, byteLength: content.byteLength, sha256 };
  }

  async get(objectKey: string): Promise<Uint8Array> {
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: objectKey }));
    if (!result.Body) throw new Error("Artifact body is unavailable.");
    return result.Body.transformToByteArray();
  }

  async delete(objectKey: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: objectKey }));
  }
}

function safeSegment(value: string): string {
  const safe = value.replace(/[^\w.-]/g, "-");
  if (!safe) throw new Error("Artifact organization is invalid.");
  return safe;
}

function digest(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}
