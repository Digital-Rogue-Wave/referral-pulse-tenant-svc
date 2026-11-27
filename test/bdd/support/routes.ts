/**
 * Every route handler the running test application registered, read from Nest's own metadata (US1.3.2, US1.3.3).
 */

import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA, VERSION_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';

import { getTestApp } from './app.bootstrap';

export interface RegisteredRoute {
    /** `METHOD /v{declared version}/{controller path}/{handler path}` — the controller's own declaration. */
    route: string;
    method: string;
    /** The URL the route answers on: the `api` prefix and URI version (`v1` by default) included. */
    url: string;
    handler: object;
    controller: object;
}

const join = (...parts: string[]): string =>
    parts
        .flatMap((part) => part.split('/'))
        .filter(Boolean)
        .join('/');

export function registeredRoutes(): RegisteredRoute[] {
    const routes: RegisteredRoute[] = [];
    for (const module of getTestApp().get(ModulesContainer).values()) {
        for (const wrapper of module.controllers.values()) {
            const controller = wrapper.metatype as unknown as { prototype: Record<string, unknown> } | null;
            if (!controller) {
                continue;
            }
            const base = String(Reflect.getMetadata(PATH_METADATA, controller) ?? '');
            // A version-neutral controller carries a symbol, a multi-version one an array: only a plain string is a prefix.
            const declaredVersion: unknown = Reflect.getMetadata(VERSION_METADATA, controller);
            const version = typeof declaredVersion === 'string' ? declaredVersion : undefined;
            // The application's default URI version applies to a controller that declares none.
            const urlVersion = declaredVersion === undefined ? '1' : version;
            for (const name of Object.getOwnPropertyNames(controller.prototype)) {
                const handler = controller.prototype[name];
                if (name === 'constructor' || typeof handler !== 'function' || Reflect.getMetadata(PATH_METADATA, handler) === undefined) {
                    continue;
                }
                const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number];
                const path = String(Reflect.getMetadata(PATH_METADATA, handler));
                routes.push({
                    route: `${method} /${join(version ? `v${version}` : '', base, path)}`,
                    method,
                    url: `/${join('api', urlVersion ? `v${urlVersion}` : '', base, path)}`,
                    handler,
                    controller
                });
            }
        }
    }
    return routes;
}

/** Whether the handler or its controller carries this metadata key. */
export function declares(route: RegisteredRoute, key: string): boolean {
    return Reflect.getMetadata(key, route.handler) !== undefined || Reflect.getMetadata(key, route.controller) !== undefined;
}
