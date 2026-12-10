/**
 * managePDNS.js - Manages the zones and records of the PowerDNS server in a DNS service VM. Calls
 * the PowerDNS API on the VM's localhost through the Qemu guest agent, the API key never leaves the VM.
 *
 * Params - 0 - VM name, 1 - operation, rest depend on the operation
 *  zones - lists the zones
 *  records - lists the records of all the zones
 *  addzone - 2 - zone, 3 - comma separated nameserver hostnames
 *  deletezone - 2 - zone
 *  setrecord - 2 - zone, 3 - record name (@, relative or absolute), 4 - type, 5 - TTL,
 *      6 - base64 encoded JSON array of the record values
 *  deleterecord - 2 - zone, 3 - record name, 4 - type
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const createVM = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/createVM.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

const LOOKUP_OPERATIONS = ["zones", "records"], EDIT_OPERATIONS = ["addzone", "deletezone", "setrecord", "deleterecord"],
    RECORD_TYPES = ["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "CAA", "PTR"],
    HOSTNAME = /^(\*\.)?([a-z0-9_]([a-z0-9_-]*[a-z0-9])?\.)+$/, GUEST_EXEC_MAX_WAIT = 30;

/**
 * Manages the PowerDNS zones and records
 * @param {array} params The incoming params, see above for param documentation.
 */
module.exports.exec = async function(params) {
    const [vm_name_raw, operation, zone_raw, ...args] = [...params];
    if (!LOOKUP_OPERATIONS.includes(operation) && !EDIT_OPERATIONS.includes(operation)) return _error(params, "Bad operation");
    if (!roleman.checkAccess(LOOKUP_OPERATIONS.includes(operation) ?
            roleman.ACTIONS.lookup_project_resource : roleman.ACTIONS.edit_project_resource)) {
        params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT(); }

    const vm = await dbAbstractor.getVM(createVM.resolveVMName(vm_name_raw));
    if (!vm) return _error(params, "Bad VM name or VM not found");
    const hostInfo = await dbAbstractor.getHostEntry(vm.hostname);
    if (!hostInfo) return _error(params, "Bad hostname for the VM or host not found");
    const pdns = (method, path, body) => _callPDNS(vm.name, hostInfo, params.consoleHandlers, method, path, body);

    if (operation == "zones") {
        const result = await pdns("GET", "/zones"); if (!result.result) return result;
        return {...CMD_CONSTANTS.TRUE_RESULT(), zones: result.response.map(zone => ({name: zone.name, kind: zone.kind, serial: zone.serial}))};
    }
    if (operation == "records") {
        const result = await pdns("GET", "/search-data?q=*&object_type=record&max=10000"); if (!result.result) return result;
        const rrsets = {}; for (const record of result.response)
            (rrsets[`${record.zone}|${record.name}|${record.type}`] ||= {zone: record.zone, name: record.name,
                type: record.type, ttl: record.ttl, values: []}).values.push(record.content);
        return {...CMD_CONSTANTS.TRUE_RESULT(), records: Object.values(rrsets)};
    }

    const zone = _hostname(zone_raw); if (!zone) return _error(params, "Bad zone name");
    if (operation == "addzone") {
        const nameservers = (args[0]||"").split(/[\s,]+/).filter(ns => ns).map(_hostname);
        if (!nameservers.length || nameservers.includes(null)) return _error(params, "Bad nameserver hostnames");
        return await pdns("POST", "/zones", {name: zone, kind: "Native", nameservers, rrsets: [{name: zone, type: "SOA", ttl: 3600,
            records: [{content: `${nameservers[0]} hostmaster.${zone} 1 10800 3600 604800 3600`, disabled: false}]}]});
    }
    if (operation == "deletezone") return await pdns("DELETE", `/zones/${zone}`);

    const [name_raw, type_raw, ttl_raw, values_raw] = args, type = (type_raw||"").toUpperCase(), name = _recordName(name_raw, zone);
    if (!name) return _error(params, `Bad record name, it must be @, a name inside ${zone} or end with .${zone}`);
    if ((!RECORD_TYPES.includes(type)) || (type == "NS" && name == zone)) return _error(params,
        `Bad record type, allowed types are ${RECORD_TYPES.join(", ")} and the zone's own NS records can't be changed`);
    if (operation == "deleterecord") return await pdns("PATCH", `/zones/${zone}`, {rrsets: [{name, type, changetype: "DELETE"}]});

    const ttl = parseInt(ttl_raw); if (!(ttl >= 60 && ttl <= 86400)) return _error(params, "TTL must be between 60 and 86400 seconds");
    let values; try {values = JSON.parse(Buffer.from(values_raw||"", "base64").toString("utf8"));} catch (err) {values = null;}
    if (!Array.isArray(values) || !values.length || values.some(value => typeof value != "string" || !value.trim()))
        return _error(params, "Record values are missing");
    const records = values.map(value => ({content: type == "TXT" && !value.trim().startsWith('"') ?
        JSON.stringify(value.trim()) : value.trim(), disabled: false}));
    return await pdns("PATCH", `/zones/${zone}`, {rrsets: [{name, type, ttl, changetype: "REPLACE", records}]});
}

async function _callPDNS(vm_name, hostInfo, consoleHandlers, method, path, body) {
    const command = `echo ${CMD_CONSTANTS.SCRIPT_JSONOUT_SPLITTER}; curl -sS -w '\\n%{http_code}' -X ${method} `+
        `-H "X-API-Key: $(cat /root/pdns_api_key)" -H 'Content-Type: application/json' ${body?"--data-binary @- ":""}`+
        `'http://127.0.0.1:8081/api/v1/servers/localhost${path}'`;
    const results = await xforge({
        colors: KLOUD_CONSTANTS.COLORED_OUT,
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        console: consoleHandlers,
        other: [
            hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/guestExec.sh`, vm_name, Buffer.from(command).toString("base64"),
            body ? Buffer.from(JSON.stringify(body)).toString("base64") : "-", GUEST_EXEC_MAX_WAIT
        ]
    });
    if (!results.result) {
        const err = `Unable to reach PowerDNS in the VM. ${results.stderr||results.err||""}`;
        consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err); }

    const output = (results.stdout||"").replace(/\[SSH_CMD PID:\d+\] \[OUT\]\n/g, "").split(CMD_CONSTANTS.SCRIPT_JSONOUT_SPLITTER).pop().trim();
    const lines = output.split("\n"), status = parseInt(lines.pop()), text = lines.join("\n");
    let response; try {response = text ? JSON.parse(text) : {};} catch (err) {response = {error: text};}
    if (status >= 200 && status < 300) return {...CMD_CONSTANTS.TRUE_RESULT(text), response};
    const err = `PowerDNS error ${status||""}: ${response.error||text}`; consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);
}

function _hostname(raw) {
    const hostname = (raw||"").trim().toLowerCase().replace(/\.?$/, ".");
    return HOSTNAME.test(hostname) && !hostname.startsWith("*") ? hostname : null;
}

function _recordName(raw, zone) {
    const name = (raw||"").trim().toLowerCase();
    const fqdn = (name == "" || name == "@") ? zone : name.endsWith(".") ? name : `${name}.${zone}`;
    return (fqdn == zone || fqdn.endsWith(`.${zone}`)) && HOSTNAME.test(fqdn) ? fqdn : null;
}

function _error(params, err) { params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err); }
