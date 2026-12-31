import { respond } from "../../server/supply.js";

export const onRequestGet = ({ request, env }) => respond(request, env, "total-supply");
