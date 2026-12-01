/** Control-plane URL for each Archil region. Mirrors `disk`'s table until `disk` adopts this one. */
export const REGION_URLS: Readonly<Record<string, string>> = {
  "aws-us-east-1": "https://control.green.us-east-1.aws.prod.archil.com",
  "aws-us-west-2": "https://control.green.us-west-2.aws.prod.archil.com",
  "aws-eu-west-1": "https://control.green.eu-west-1.aws.prod.archil.com",
  "gcp-us-central1": "https://control.blue.us-central1.gcp.prod.archil.com",
};

/** Returns the control-plane URL for a region such as `aws-us-west-2`. */
export function controlPlaneUrl(region: string): string {
  const url = REGION_URLS[region];
  if (!url) {
    throw new Error(`Unknown region "${region}". Valid regions: ${Object.keys(REGION_URLS).join(", ")}`);
  }
  return url;
}
