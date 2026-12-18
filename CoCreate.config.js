module.exports = {
    "organizationId": "",
    "key": "",
    "host": "",
    "sources": [
        {
            "array": "files",
            "object": {
                "name": "index.html",
                "path": "/docs/udp",
                "pathname": "/docs/udp/index.html",
                "src": "{{./docs/index.html}}",
                "host": ["*"],
                "directory": "udp",
                "content-type": "text/html",
                "public": "true"
            }
        }
    ]
};
