-- Creative Agent Lightroom Classic 15.0 bridge extension.
-- Bridge handlers return native readbacks and throw failures to LrTasks.pcall.
local application = import 'LrApplication'
local develop = import 'LrDevelopController'
local view = import 'LrApplicationView'
local tasks = import 'LrTasks'
local date = import 'LrDate'
local functionContext = import 'LrFunctionContext'

local M = {}
local observations
local generation = 0
local lastChange = nil

local function fields(params, allowed)
    if type(params) ~= "table" then error("Expected a parameter table", 2) end
    for key in pairs(params) do
        if not allowed[key] then error("Unexpected argument " .. tostring(key), 2) end
    end
end

local function number(value, low, high, label, integral)
    if type(value) ~= "number" or value ~= value or value < low or value > high
        or (integral and value % 1 ~= 0) then
        error("Invalid " .. label, 2)
    end
    return value
end

local function identifier(value, label)
    if type(value) ~= "string" or #value == 0 or #value > 200 or value:find("%c") then
        error("Invalid " .. label, 2)
    end
    return value
end

local function pick(value, allowed, label)
    if type(value) ~= "string" or not allowed[value] then error("Invalid " .. label, 2) end
    return value
end

local function boolean(value, label)
    if value == nil then return false end
    if type(value) ~= "boolean" then error("Invalid " .. label, 2) end
    return value
end

local function catalogFor(params)
    local version = application.versionTable()
    if type(version) ~= "table" or version.major ~= 15 or version.minor ~= 0 then
        error("HandlerCreative15 requires Lightroom Classic 15.0", 2)
    end
    local catalog = application.activeCatalog()
    if not catalog then error("No active catalog", 2) end
    if params.catalog_path and catalog:getPath() ~= params.catalog_path then
        error("The active catalog changed", 2)
    end
    return catalog
end

local function activePhoto(params, inDevelop)
    local catalog = catalogFor(params)
    if inDevelop and view.getCurrentModuleName() ~= "develop" then
        error("The requested action requires the Develop module", 2)
    end
    local photo = catalog:getTargetPhoto()
    local id = identifier(params.photo_id, "photo_id")
    if not photo or tostring(photo.localIdentifier) ~= id then
        error("The requested photo is not the current target", 2)
    end
    return id
end

local function native(namespace, method, ...)
    local fn = namespace[method]
    if type(fn) ~= "function" then error("Lightroom did not export " .. method, 2) end
    local ok, first, second = tasks.pcall(fn, ...)
    if not ok then error(method .. " failed: " .. tostring(first), 2) end
    if first == false then error(method .. " refused the requested operation: " .. tostring(second), 2) end
    return first, second
end

local function openRemoveTool(params)
    activePhoto(params, true)
    native(develop, "goToRemove")
    tasks.sleep(0.3)
    return activePhoto(params, true)
end

local function record(id, action, value)
    local state = value == nil and "native_void" or "readback"
    return { ok = true, photo_id = id, action = action, state = state, value = value }
end

local function advance(reason, photoId)
    generation = generation + 1
    lastChange = { reason = reason, photo_id = photoId, generation = generation, at = date.currentTime() }
end

local qualities = { preview = true, standard = true, best = true }
function M.ai_reflection_removal(params)
    fields(params, { action = true, photo_id = true, catalog_path = true, amount = true, quality = true })
    local action = pick(params.action or "inspect", { inspect = true, toggle = true, amount = true, quality = true }, "action")
    local amount, quality
    if action == "amount" or (action == "toggle" and params.amount ~= nil) then
        amount = number(params.amount, -100, 100, "amount")
    end
    if action == "quality" or (action == "toggle" and params.quality) then
        quality = pick(params.quality, qualities, "quality")
    end
    local id = openRemoveTool(params)
    if action == "toggle" then
        native(develop, "toggleReflectionRemoval", amount, quality)
    elseif action == "amount" then
        native(develop, "changeReflectionRemovalAmount", amount)
    elseif action == "quality" then
        native(develop, "changeReflectionRemovalQuality", quality)
    end
    return record(id, action, native(develop, "getReflectionRemovalPanelState"))
end

function M.ai_distracting_people(params)
    fields(params, { action = true, photo_id = true, catalog_path = true })
    local action = pick(params.action, { detect = true, apply = true }, "action")
    local id = openRemoveTool(params)
    if action == "detect" then
        return record(id, action, native(develop, "detectDistractingPeople"))
    end
    return record(id, action, native(develop, "applyRemovalOnDetectedDistractingPeople"))
end

local swatchLimits = {
    SrcHue = {0, 6}, SrcSat = {0, 1}, SrcLum = {0, 1}, HueShift = {-1, 1},
    SatScale = {-1, 1}, LumScale = {-1, 1}, Variance = {-1, 1}, RangeAmount = {0, 1},
    HueRange = true, SatRange = true, LumRange = true,
}
local function swatch(value, requireSource)
    fields(value, swatchLimits)
    if next(value) == nil then error("Empty color swatch", 2) end
    if requireSource and (value.SrcHue == nil or value.SrcSat == nil or value.SrcLum == nil) then
        error("New swatches require SrcHue, SrcSat and SrcLum", 2)
    end
    local result = {}
    for key, input in pairs(value) do
        local bounds = swatchLimits[key]
        if bounds == true then
            if type(input) ~= "table" or #input ~= 4 then error("Expected four range handles for " .. key, 2) end
            fields(input, { [1] = true, [2] = true, [3] = true, [4] = true })
            result[key] = {}
            for i = 1, 4 do
                local handle = number(input[i], -1, 1, key)
                if i > 1 and handle < result[key][i - 1] then error("Range handles must be ordered", 2) end
                result[key][i] = handle
            end
        else
            result[key] = number(input, bounds[1], bounds[2], key)
        end
    end
    return result
end

function M.point_color_swatches(params)
    fields(params, { action = true, photo_id = true, catalog_path = true, index = true, swatch = true, for_masking = true })
    local id = activePhoto(params, true)
    local action = pick(params.action or "selected", { selected = true, add = true, select = true, update = true, delete = true }, "action")
    local masked = boolean(params.for_masking, "for_masking")
    if action == "add" then
        native(develop, "addPointColorSwatch", swatch(params.swatch, true), masked)
    elseif action == "select" then
        native(develop, "selectPointColorSwatch", number(params.index, 1, 8, "index", true), masked)
    elseif action == "update" then
        native(develop, "updateSelectedPointColorSwatch", swatch(params.swatch, false), masked)
    elseif action == "delete" then
        native(develop, "deletePointColorSwatch", false, number(params.index, 1, 8, "index", true), masked)
    end
    return record(id, action, native(develop, "getSelectedPointColorSwatchIndex", masked))
end

function M.lens_blur_bokeh(params)
    fields(params, { photo_id = true, catalog_path = true, bokeh = true })
    local id = activePhoto(params, true)
    if params.bokeh then
        native(develop, "setLensBlurBokeh", pick(params.bokeh,
            { Circle = true, SoapBubble = true, Blade = true, Ring = true, Anamorphic = true }, "bokeh"))
    end
    return record(id, params.bokeh and "set" or "get", native(develop, "getSelectedLensBlurBokeh"))
end

local maskTypes = {
    brush = {}, gradient = {}, radialGradient = {},
    rangeMask = { color = true, luminance = true, depth = true },
    aiSelection = { subject = true, sky = true, background = true, objects = true, people = true, landscape = true },
}
function M.mask_boolean_ops(params)
    fields(params, { action = true, photo_id = true, catalog_path = true, mask_id = true, mask_param = true,
        mask_type = true, mask_subtype = true })
    local id = activePhoto(params, true)
    local action = pick(params.action, { intersect = true, duplicate_invert = true, toggle_hide = true }, "action")
    local result
    if action == "intersect" then
        local mode = pick(params.mask_type, maskTypes, "mask_type")
        local options = maskTypes[mode]
        local subtype
        if next(options) ~= nil then
            subtype = pick(params.mask_subtype, options, "mask_subtype")
        elseif params.mask_subtype ~= nil then
            error("mask_subtype is unavailable for this mask type", 2)
        end
        result = native(develop, "intersectWithCurrentMask", mode, subtype)
    else
        local method = action == "duplicate_invert" and "duplicateAndInvertMask" or "toggleHideMask"
        result = native(develop, method, identifier(params.mask_id, "mask_id"),
            params.mask_param and identifier(params.mask_param, "mask_param") or nil)
    end
    return record(id, action, result)
end

local variation = { next = "gotoNextVariation", previous = "gotoPreviousVariation", delete = "deleteSelectedVariation" }
function M.removal_variation(params)
    fields(params, { action = true, photo_id = true, catalog_path = true })
    local id = activePhoto(params, true)
    local action = pick(params.action, variation, "action")
    return record(id, action, native(develop, variation[action]))
end

function M.edit_in_photoshop(params)
    fields(params, { photo_id = true, catalog_path = true })
    local id = activePhoto(params, false)
    return record(id, "edit_in_photoshop", native(develop, "editInPhotoshop"))
end

local metadataKeys = { "path", "fileFormat", "rating", "lastEditTime", "editCount", "isVirtualCopy", "uuid" }

function M.export_catalog_delta_index(params)
    fields(params, { catalog_path = true, since = true, until_time = true, after_id = true, limit = true })
    local catalog = catalogFor(params)
    local since = number(params.since or 0, 0, 1e12, "since")
    local upper = number(params.until_time or date.currentTime(), since, 1e12, "until_time")
    local afterId = number(params.after_id or 0, 0, 9007199254740991, "after_id", true)
    if params.after_id ~= nil and params.until_time == nil then error("Pagination requires until_time", 2) end
    local limit = number(params.limit or 250, 1, 1000, "limit", true)
    local byId = {}
    for _, photo in ipairs(catalog:getAllPhotos()) do
        local id = tonumber(photo.localIdentifier)
        if id and id > afterId then byId[#byId + 1] = { id = id, photo = photo } end
    end
    table.sort(byId, function(a, b) return a.id < b.id end)
    local startGeneration = generation
    local rows = {}
    local continued = false
    for first = 1, #byId, 250 do
        local batch = {}
        for i = first, math.min(first + 249, #byId) do batch[#batch + 1] = byId[i].photo end
        local metadata = catalog:batchGetRawMetadata(batch, metadataKeys)
        for i, photo in ipairs(batch) do
            local data = assert(metadata[photo], "Catalog metadata lookup did not return the requested photo")
            local edited = data.lastEditTime or 0
            if edited >= since and edited <= upper then
                if #rows == limit then continued = true; break end
                rows[#rows + 1] = {
                    photo_id = tostring(byId[first + i - 1].id), path = data.path, uuid = data.uuid,
                    file_format = data.fileFormat, rating = data.rating, last_edit_time = edited,
                    edit_count = data.editCount, is_virtual_copy = data.isVirtualCopy,
                }
            end
        end
        if continued then break end
    end
    return { ok = true, catalog_path = catalog:getPath(), since = since, until_time = upper,
        rows = rows, next_after_id = continued and tonumber(rows[#rows].photo_id) or nil,
        generation = generation, changed_during_read = generation ~= startGeneration }
end

function M.register_change_observers(params)
    fields(params, { action = true, catalog_path = true, ttl_seconds = true })
    local catalog = catalogFor(params)
    local action = pick(params.action or "register", { register = true, stop = true, status = true }, "action")
    local path = catalog:getPath()
    if action == "stop" and observations then
        observations.active = false
    elseif action == "register" and not (observations and observations.active and observations.path == path) then
        if observations then observations.active = false end
        if view.getCurrentModuleName() ~= "develop" then error("Register observers in the Develop module", 2) end
        local ttl = number(params.ttl_seconds or 3600, 1, 86400, "ttl_seconds", true)
        local watch = { path = path, active = true, ready = false, expires_at = date.currentTime() + ttl }
        observations = watch
        functionContext.postAsyncTaskWithContext("Creative15 cache observers", function(context)
            local function invalidate(reason)
                if not watch.active or date.currentTime() >= watch.expires_at then return end
                local current = application.activeCatalog()
                if not current or current:getPath() ~= watch.path then watch.active = false; return end
                local photo = current:getTargetPhoto()
                advance(reason, photo and tostring(photo.localIdentifier) or nil)
            end
            local ok, failure = tasks.pcall(function()
                native(develop, "addAdjustmentChangeObserver", context, watch, function() invalidate("develop") end)
                native(application, "addActivePhotoChangeObserver", context, watch, function() invalidate("active_photo") end)
            end)
            if not ok then watch.error = tostring(failure); watch.active = false; return end
            watch.ready = true
            while watch.active and date.currentTime() < watch.expires_at do tasks.sleep(0.25) end
            watch.active = false
        end)
        local waitUntil = date.currentTime() + 2
        while watch.active and not watch.ready and date.currentTime() < waitUntil do tasks.sleep(0.02) end
        if not watch.ready then
            watch.active = false
            error(watch.error or "Observer registration did not complete", 2)
        end
    end
    local watch = observations
    if watch and watch.error and action ~= "stop" then error(watch.error, 2) end
    return { ok = true, registered = watch and watch.path == path and watch.active and watch.ready or false,
        generation = generation, last_change = lastChange, expires_at = watch and watch.expires_at or nil }
end

return M
