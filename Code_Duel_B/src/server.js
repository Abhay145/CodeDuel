const app = require("./app");
const http = require("http");

const PORT = process.env.PORT || 4000;
const server = http.createServer(app);

app.locals.live = require("./liveRooms").attachLiveRooms(server, app.locals.origins);

server.listen(PORT, process.env.BIND_HOST, () => {
  console.log(`🚀 Server running in ${process.env.NODE_ENV || "development"} mode`);
  console.log(`🚀 Listening on port ${PORT}`);
  console.log(`🏥 Health check URL: http://localhost:${PORT}/health`);
});
