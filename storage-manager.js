// storage-manager.js
// Ruslan The Teacher — менеджер даних (мульти-студентська версія, schema v2)
// Сумісність: зберігає старі методи v1 і працює з активним студентом.

"use strict";

(function (global) {
    const LEGACY_KEY = 'english_placement_progress';          // v1, лишається як є (резерв)
    const LEGACY_BACKUP_KEY = 'english_placement_progress_backup_pre_v2';
    const STORE_KEY = 'rt_students_v2';
    const ACTIVE_KEY = 'rt_active_student_v2';
    const MIGRATION_META_KEY = 'rt_migration_v2_meta';
    const SCHEMA_STUDENT = 1;     // схема запису студента (як у v1)
    const SCHEMA_STORE = 2;       // схема всього сховища

    const ERR = {
        NO_STORAGE: 'NO_STORAGE',
        CORRUPT: 'CORRUPT_DATA',
        NO_ACTIVE: 'NO_ACTIVE_STUDENT',
        NOT_FOUND: 'STUDENT_NOT_FOUND',
        INVALID: 'INVALID_DATA',
        WRITE: 'WRITE_FAILED',
        CONFLICT: 'ID_CONFLICT'
    };

    function fail(code, message, extra) {
        return Object.assign({ success: false, code: code, error: message }, extra || {});
    }

    function generateUUID() {
        if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
            const r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8);
            return v.toString(16);
        });
    }

    function nowISO() { return new Date().toISOString(); }

    // --- низькорівневе читання/запис ---

    function storageAvailable() {
        // Лише читання: помилка запису (квота) — окремий випадок, не «немає сховища»
        try { localStorage.getItem(STORE_KEY); return true; }
        catch (e) { return false; }
    }

    function fingerprint(str) {
        let h = 5381;
        for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
        return (h >>> 0).toString(16) + ':' + str.length;
    }

    // Повертає {ok:true, raw, value} або {ok:false, raw, code}
    function readKey(key) {
        let raw;
        try { raw = localStorage.getItem(key); }
        catch (e) { return { ok: false, code: ERR.NO_STORAGE, raw: null }; }
        if (raw === null) return { ok: true, raw: null, value: null };
        try { return { ok: true, raw: raw, value: JSON.parse(raw) }; }
        catch (e) { return { ok: false, code: ERR.CORRUPT, raw: raw }; }
    }

    function writeKey(key, value) {
        try { localStorage.setItem(key, JSON.stringify(value)); return true; }
        catch (e) { return false; }
    }

    // Зберегти сирий рядок у окремий ключ перед небезпечною операцією
    function preserveRaw(key, raw) {
        if (raw === null || raw === undefined) return true;
        try { localStorage.setItem(key, raw); return true; }
        catch (e) { return false; }
    }

    // --- валідація ---

    function validateStudent(s) {
        if (!s || typeof s !== 'object') return false;
        if (s.schemaVersion !== SCHEMA_STUDENT) return false;
        if (!s.profile || typeof s.profile.studentId !== 'string' || !s.profile.studentId) return false;
        if (!s.history || !Array.isArray(s.history.entryTests) || !Array.isArray(s.history.placements)) return false;
        return true;
    }

    function validateStore(store) {
        if (!store || typeof store !== 'object') return false;
        if (store.schemaVersion !== SCHEMA_STORE) return false;
        if (!store.students || typeof store.students !== 'object' || Array.isArray(store.students)) return false;
        return Object.keys(store.students).every(id => validateStudent(store.students[id]) && store.students[id].profile.studentId === id);
    }

    function emptyStudent(displayName, id) {
        return {
            schemaVersion: SCHEMA_STUDENT,
            profile: { studentId: id || generateUUID(), displayName: displayName || 'Студент', createdAt: nowISO() },
            status: { recommendedLevel: null, confirmedLevel: null, lastActive: nowISO() },
            history: { entryTests: [], placements: [] }
        };
    }

    // --- читання сховища v2 ---

    // Повертає {ok:true, store} або помилку. Ніколи не підміняє пошкоджені дані порожніми.
    function loadStore() {
        if (!storageAvailable()) return fail(ERR.NO_STORAGE, 'localStorage недоступний. Перевірте налаштування приватності браузера.');
        const r = readKey(STORE_KEY);
        if (!r.ok) {
            if (r.code === ERR.CORRUPT) {
                const backupKey = STORE_KEY + '_corrupt_' + Date.now();
                preserveRaw(backupKey, r.raw);
                return fail(ERR.CORRUPT, 'Дані сховища пошкоджені. Оригінал збережено у ' + backupKey + '.', { backupKey: backupKey });
            }
            return fail(r.code, 'Помилка читання сховища.');
        }
        if (r.value === null) return { ok: true, store: { schemaVersion: SCHEMA_STORE, students: {} }, isNew: true };
        if (!validateStore(r.value)) {
            const backupKey = STORE_KEY + '_invalid_' + Date.now();
            preserveRaw(backupKey, r.raw);
            return fail(ERR.INVALID, 'Структура даних некоректна. Оригінал збережено у ' + backupKey + '.', { backupKey: backupKey });
        }
        return { ok: true, store: r.value, isNew: false };
    }

    function saveStore(store) {
        return writeKey(STORE_KEY, store)
            ? { ok: true }
            : fail(ERR.WRITE, 'Не вдалося записати дані. Перевірте місце в сховищі браузера.');
    }

    function getActiveId(store) {
        const r = readKey(ACTIVE_KEY);
        if (!r.ok) return null;
        const id = r.value;
        return (typeof id === 'string' && store.students[id]) ? id : null;
    }

    // --- міграція v1 → v2 (ідемпотентна) ---

    function migrateFromV1(store) {
        const legacy = readKey(LEGACY_KEY);
        if (!legacy.ok) return { ok: false, error: fail(legacy.code, 'Старі дані пошкоджені. Міграцію зупинено, дані не змінено.') };
        if (legacy.value === null) return { ok: true, migrated: false };

        // ідемпотентність: та сама версія старих даних уже перенесена — не переносимо знову
        const fp = fingerprint(legacy.raw);
        const meta = readKey(MIGRATION_META_KEY);
        if (meta.ok && meta.value && meta.value.fingerprint === fp) {
            return { ok: true, migrated: false, studentId: meta.value.studentId };
        }

        const v = legacy.value;
        const isV1 = v && v.schemaVersion === SCHEMA_STUDENT && validateStudent(v);
        const isLegacyOld = v && !v.schemaVersion && (v.entryTest || v.placementA1 || v.placementA2 || v.placementB1 || v.placementB2 || v.placementC1);
        if (!isV1 && !isLegacyOld) {
            return { ok: false, error: fail(ERR.INVALID, 'Старі дані мають невідомий формат. Міграцію зупинено, дані не змінено.') };
        }
        if (!preserveRaw(LEGACY_BACKUP_KEY, legacy.raw)) {
            return { ok: false, error: fail(ERR.WRITE, 'Не вдалося створити резервну копію перед міграцією.') };
        }

        let student;
        if (isV1) {
            student = JSON.parse(JSON.stringify(v));
        } else {
            student = emptyStudent('Imported Student');
            if (v.entryTest && typeof v.entryTest === 'object') {
                student.history.entryTests.push({
                    attemptId: 1, uuid: generateUUID(), date: v.entryTest.completedAt || nowISO(),
                    score: v.entryTest.score || 0, total: v.entryTest.total || 35,
                    recommendedRoute: v.entryTest.route || 'Unknown', stats: v.entryTest.stats || {},
                    rawAnswers: v.entryTest.answers || {}
                });
                student.status.recommendedLevel = v.entryTest.route || null;
            }
            ['A1', 'A2', 'B1', 'B2', 'C1'].forEach(lv => {
                const p = v['placement' + lv];
                if (p && typeof p === 'object') {
                    student.history.placements.push({
                        attemptId: student.history.placements.length + 1, uuid: generateUUID(),
                        testLevel: lv, date: p.completedAt || nowISO(), score: p.score || 0, total: p.total || 30,
                        resultLevel: p.result || 'Unknown', skills: p.skills || {}, topicPerformance: p.topicPerformance || {},
                        strengths: p.strengths || [], weaknesses: p.weaknesses || [], learningPlan: p.learningPlan || null,
                        answers: {}
                    });
                    student.status.confirmedLevel = p.result || student.status.confirmedLevel;
                }
            });
        }

        if (store.students[student.profile.studentId]) {
            writeKey(MIGRATION_META_KEY, { fingerprint: fp, studentId: student.profile.studentId, at: nowISO() });
            return { ok: true, migrated: false, studentId: student.profile.studentId };
        }
        store.students[student.profile.studentId] = student;
        // мітку пишемо разом зі сховищем у openStore (після успішного saveStore)
        store._pendingMigrationMeta = { fingerprint: fp, studentId: student.profile.studentId, at: nowISO() };
        return { ok: true, migrated: true, studentId: student.profile.studentId };
    }

    // Головна точка входу: гарантує, що сховище прочитане і стару версію перенесено
    function openStore() {
        const loaded = loadStore();
        if (!loaded.ok) return loaded;
        const store = loaded.store;
        const mig = migrateFromV1(store);
        if (!mig.ok) return mig.error;
        const pending = store._pendingMigrationMeta;
        delete store._pendingMigrationMeta;
        if (mig.migrated || loaded.isNew) {
            const saved = saveStore(store);
            if (!saved.ok) return saved;
            if (pending) writeKey(MIGRATION_META_KEY, pending);
        }
        return { ok: true, store: store };
    }

    // --- ПУБЛІЧНИЙ API ---

    const RTStorageManager = {

        // ---- сховище ----
        getStorageStatus: function () {
            return storageAvailable() ? { isAvailable: true, error: null }
                : { isAvailable: false, error: 'localStorage недоступний. Перевірте налаштування приватності браузера.' };
        },

        // ---- студенти ----
        listStudents: function () {
            const o = openStore(); if (!o.success && o.ok !== true) return o;
            const store = o.store;
            const active = getActiveId(store);
            const list = Object.keys(store.students).map(id => {
                const s = store.students[id];
                return {
                    studentId: id, displayName: s.profile.displayName, createdAt: s.profile.createdAt,
                    lastActive: s.status.lastActive, isActive: id === active,
                    entryCount: s.history.entryTests.length, placementCount: s.history.placements.length
                };
            });
            return { success: true, data: list };
        },

        createStudent: function (displayName) {
            const o = openStore(); if (o.ok !== true) return o;
            const name = (typeof displayName === 'string' && displayName.trim()) ? displayName.trim().substring(0, 50) : 'Студент';
            const student = emptyStudent(name);
            o.store.students[student.profile.studentId] = student;
            const saved = saveStore(o.store);
            if (!saved.ok) return saved;
            return { success: true, data: student };
        },

        getStudent: function (studentId) {
            const o = openStore(); if (o.ok !== true) return o;
            const s = o.store.students[studentId];
            return s ? { success: true, data: s } : fail(ERR.NOT_FOUND, 'Студента з таким ID не знайдено.');
        },

        selectStudent: function (studentId) {
            const o = openStore(); if (o.ok !== true) return o;
            if (!o.store.students[studentId]) return fail(ERR.NOT_FOUND, 'Студента з таким ID не знайдено. Активного студента не змінено.');
            return writeKey(ACTIVE_KEY, studentId)
                ? { success: true, studentId: studentId }
                : fail(ERR.WRITE, 'Не вдалося зберегти вибір студента.');
        },

        getActiveStudentId: function () {
            const o = openStore(); if (o.ok !== true) return o;
            const id = getActiveId(o.store);
            return id ? { success: true, studentId: id } : fail(ERR.NO_ACTIVE, 'Студента не вибрано.');
        },

        updateStudent: function (updates) {
            const o = openStore(); if (o.ok !== true) return o;
            const id = getActiveId(o.store);
            if (!id) return fail(ERR.NO_ACTIVE, 'Студента не вибрано.');
            const s = o.store.students[id];
            if (updates && typeof updates.displayName === 'string' && updates.displayName.trim()) {
                s.profile.displayName = updates.displayName.trim().substring(0, 50);
            }
            s.status.lastActive = nowISO();
            const saved = saveStore(o.store);
            return saved.ok ? { success: true, data: s } : saved;
        },

        // ---- активний студент (сумісні з v1 методи) ----
        getProfile: function () {
            const o = openStore(); if (o.ok !== true) return o;
            const id = getActiveId(o.store);
            if (!id) return fail(ERR.NO_ACTIVE, 'Студента не вибрано.');
            return { success: true, data: o.store.students[id] };
        },

        createProfile: function (displayName) {
            // Сумісність: створює студента і робить його активним, якщо активного немає.
            const created = this.createStudent(displayName);
            if (!created.success) return created;
            const o = openStore();
            if (o.ok !== true) return o;
            if (!getActiveId(o.store)) this.selectStudent(created.data.profile.studentId);
            return created;
        },

        addEntryAttempt: function (testResult) {
            if (!testResult || typeof testResult !== 'object') return fail(ERR.INVALID, 'Некоректні дані тесту.');
            const o = openStore(); if (o.ok !== true) return o;
            const id = getActiveId(o.store);
            if (!id) return fail(ERR.NO_ACTIVE, 'Студента не вибрано. Результат не збережено.');
            const s = o.store.students[id];
            const attempt = {
                attemptId: s.history.entryTests.length + 1, uuid: generateUUID(), date: nowISO(),
                score: testResult.score || 0, total: testResult.total || 35,
                recommendedRoute: testResult.route || testResult.recommendedRoute || 'Unknown', stats: testResult.stats || {},
                rawAnswers: testResult.answers || {}
            };
            s.history.entryTests.push(attempt);
            s.status.recommendedLevel = attempt.recommendedRoute;
            s.status.lastActive = nowISO();
            const saved = saveStore(o.store);
            return saved.ok ? { success: true, attemptId: attempt.attemptId, data: attempt } : saved;
        },

        addPlacementAttempt: function (testLevel, testResult) {
            if (!testLevel || !testResult || typeof testResult !== 'object') return fail(ERR.INVALID, 'Некоректні дані тесту.');
            const o = openStore(); if (o.ok !== true) return o;
            const id = getActiveId(o.store);
            if (!id) return fail(ERR.NO_ACTIVE, 'Студента не вибрано. Результат не збережено.');
            const s = o.store.students[id];
            const attempt = {
                attemptId: s.history.placements.length + 1, uuid: generateUUID(),
                testLevel: String(testLevel).toUpperCase(), date: nowISO(),
                score: testResult.score || 0, total: testResult.total || 30,
                resultLevel: testResult.result || testResult.resultLevel || 'Unknown', skills: testResult.skills || {},
                topicPerformance: testResult.topicPerformance || {}, strengths: testResult.strengths || [],
                weaknesses: testResult.weaknesses || [], learningPlan: testResult.learningPlan || null,
                answers: testResult.answers || {}
            };
            s.history.placements.push(attempt);
            s.status.confirmedLevel = attempt.resultLevel;
            s.status.lastActive = nowISO();
            const saved = saveStore(o.store);
            return saved.ok ? { success: true, attemptId: attempt.attemptId, data: attempt } : saved;
        },

        getHistory: function () {
            const p = this.getProfile();
            return p.success ? { success: true, data: p.data.history } : p;
        },

        getLatestAttempt: function (type, specificLevel) {
            const h = this.getHistory();
            if (!h.success) return h;
            const hist = h.data;
            if (type === 'entry') {
                return { success: true, data: hist.entryTests.length ? hist.entryTests[hist.entryTests.length - 1] : null };
            }
            if (type === 'placement') {
                const list = specificLevel ? hist.placements.filter(p => p.testLevel === String(specificLevel).toUpperCase()) : hist.placements;
                return { success: true, data: list.length ? list[list.length - 1] : null };
            }
            return fail(ERR.INVALID, 'Невідомий тип тесту.');
        },

        // ---- експорт / імпорт (один студент) ----
        exportStudent: function (studentId) {
            const o = openStore(); if (o.ok !== true) return o;
            const id = studentId || getActiveId(o.store);
            if (!id) return fail(ERR.NO_ACTIVE, 'Студента не вибрано.');
            const s = o.store.students[id];
            if (!s) return fail(ERR.NOT_FOUND, 'Студента з таким ID не знайдено.');
            return { success: true, data: JSON.stringify(s, null, 2) };
        },

        exportProfile: function () {
            return this.exportStudent();
        },

        importStudent: function (jsonString, policy) {
            policy = policy || 'reject';
            let parsed;
            try { parsed = JSON.parse(jsonString); }
            catch (e) { return fail(ERR.INVALID, 'Невалідний JSON у файлі імпорту.'); }
            if (!validateStudent(parsed)) return fail(ERR.INVALID, 'Недійсний формат файлу імпорту.');

            const o = openStore(); if (o.ok !== true) return o;
            const id = parsed.profile.studentId;
            if (o.store.students[id]) {
                if (policy !== 'overwrite') {
                    return fail(ERR.CONFLICT, 'Студент із таким ID вже є. Імпорт скасовано, дані не змінено.');
                }
                // перед перезаписом зберігаємо поточний запис
                const backupKey = 'rt_student_backup_' + id + '_' + Date.now();
                if (!preserveRaw(backupKey, JSON.stringify(o.store.students[id]))) {
                    return fail(ERR.WRITE, 'Не вдалося створити резервну копію перед імпортом.');
                }
            }
            o.store.students[id] = parsed;
            const saved = saveStore(o.store);
            return saved.ok ? { success: true, studentId: id } : saved;
        },

        importProfile: function (jsonString, policy) {
            return this.importStudent(jsonString, policy);
        },

        validateProfile: function (data) {
            return { isValid: validateStudent(data), isLegacy: false };
        },

        migrateLegacyData: function () {
            const o = openStore();
            if (o.ok !== true) return o;
            return { success: true, message: 'Міграцію виконано або не потрібна.' };
        }
    };

    global.RTStorageManager = RTStorageManager;

})(typeof window !== 'undefined' ? window : globalThis);
