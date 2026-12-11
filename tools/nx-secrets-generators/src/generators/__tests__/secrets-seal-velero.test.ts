import {
  cleanStrictValue,
  validateS3Url,
  SecretValueError,
  withVeleroCloudCredentials,
} from "../secrets-seal"

const base = {
  bucket: "my-bucket",
  "s3-url": "https://s3.us-west-004.backblazeb2.com",
  region: "us-west-004",
  "key-id": "KEYID",
  "application-key": "APPKEY",
}

const expectedCloud =
  "[default]\naws_access_key_id=KEYID\naws_secret_access_key=APPKEY\n"

describe("withVeleroCloudCredentials", () => {
  test("builds a three line credentials file", () => {
    const result = withVeleroCloudCredentials(base)
    expect(result.cloud).toBe(expectedCloud)
    expect(result.cloud?.split("\n").filter(Boolean)).toHaveLength(3)
  })

  test("trims a leading newline from the key id", () => {
    const result = withVeleroCloudCredentials({
      ...base,
      "key-id": "\nKEYID",
    })
    expect(result["key-id"]).toBe("KEYID")
    expect(result.cloud).toBe(expectedCloud)
  })

  test("trims a trailing newline, CR and tabs from the application key", () => {
    const result = withVeleroCloudCredentials({
      ...base,
      "application-key": "\t APPKEY\r\n",
    })
    expect(result["application-key"]).toBe("APPKEY")
    expect(result.cloud).toBe(expectedCloud)
  })

  test("trims a literal backslash-n at either end, which the seal turns into a newline", () => {
    const result = withVeleroCloudCredentials({
      ...base,
      "key-id": "\\nKEYID\\n",
    })
    expect(result.cloud).toBe(expectedCloud)
  })

  test("trims the bucket, url and region", () => {
    const result = withVeleroCloudCredentials({
      ...base,
      bucket: " my-bucket\n",
      "s3-url": "\nhttps://s3.us-west-004.backblazeb2.com ",
      region: "us-west-004\n",
    })
    expect(result.bucket).toBe("my-bucket")
    expect(result["s3-url"]).toBe("https://s3.us-west-004.backblazeb2.com")
    expect(result.region).toBe("us-west-004")
  })

  test("rejects an inner space and names the field, not the value", () => {
    const secret = "SECRET PART"
    let message = ""
    try {
      withVeleroCloudCredentials({ ...base, "application-key": secret })
    } catch (error) {
      expect(error).toBeInstanceOf(SecretValueError)
      message = (error as Error).message
    }
    expect(message).toContain("velero/application-key")
    expect(message).not.toContain("SECRET")
    expect(message).not.toContain("PART")
  })

  test("rejects an inner newline and a control character", () => {
    expect(() =>
      withVeleroCloudCredentials({ ...base, "key-id": "KEY\nID" }),
    ).toThrow(SecretValueError)
    expect(() =>
      withVeleroCloudCredentials({ ...base, "key-id": "KEY\u0007ID" }),
    ).toThrow(SecretValueError)
  })

  test("rejects an empty or whitespace-only value", () => {
    expect(() => withVeleroCloudCredentials({ ...base, "key-id": "" })).toThrow(
      /velero\/key-id.*empty/,
    )
    expect(() =>
      withVeleroCloudCredentials({ ...base, "application-key": " \n\t" }),
    ).toThrow(/velero\/application-key.*empty/)
    expect(() => withVeleroCloudCredentials({ ...base, bucket: "\n" })).toThrow(
      /velero\/bucket/,
    )
  })

  test("builds no credentials file when a field is absent", () => {
    const { "key-id": _omitted, ...rest } = base
    expect(withVeleroCloudCredentials(rest).cloud).toBeUndefined()
  })
})

describe("cleanStrictValue", () => {
  test("returns a clean value unchanged", () => {
    expect(cleanStrictValue("velero/region", "us-west-004")).toBe("us-west-004")
  })
})

describe("s3-url validation", () => {
  test.each([
    "https://s3.us-west-000.backblazeb2.com",
    "http://minio.local:9000",
  ])("accepts %s", (url) => {
    expect(
      withVeleroCloudCredentials({ ...base, "s3-url": url })["s3-url"],
    ).toBe(url)
  })

  test("accepts a url that only needs trimming", () => {
    expect(
      withVeleroCloudCredentials({
        ...base,
        "s3-url": "\nhttps://s3.us-west-000.backblazeb2.com\n",
      })["s3-url"],
    ).toBe("https://s3.us-west-000.backblazeb2.com")
  })

  test.each([
    "s3.us-west-000.backblazeb2.com",
    "ftp://s3.us-west-000.backblazeb2.com",
    "https://",
    "not a url",
  ])("rejects %s and names the field", (url) => {
    expect(() => validateS3Url(url)).toThrow(SecretValueError)
    expect(() =>
      withVeleroCloudCredentials({ ...base, "s3-url": url }),
    ).toThrow(/velero\/s3-url/)
  })

  test("shows the offending url in the message", () => {
    expect(() =>
      withVeleroCloudCredentials({
        ...base,
        "s3-url": "s3.us-west-000.backblazeb2.com",
      }),
    ).toThrow(/s3\.us-west-000\.backblazeb2\.com/)
  })
})
