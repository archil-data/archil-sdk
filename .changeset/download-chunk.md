---
"disk": patch
"@archildata/python": patch
---

`downloadFile` (`download_file`) streams the file instead of fetching it 512 KiB per round trip, so a download runs at the connection's speed: about 3× faster from outside the sandbox's region and 2× faster inside it.
