require("net").connect(27017, "127.0.0.1").on("connect", function () { this.destroy(); process.exit(0) }).on("error", () => process.exit(1))
